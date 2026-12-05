/**
 * Diagnostics — opt-in freeze logger (Paramètres → Diagnostic des ralentissements).
 *
 * Distinguishes where a freeze comes from by measuring each boundary separately:
 *  - timer drift      → the page's JS thread was blocked
 *  - frame gap only   → JS was fine but nothing was painted (GPU / window / display)
 *  - slow sfx call    → a Web Audio call blocked the page (audio device)
 *  - audio clock stall, context state / output device changes → audio hardware
 *  - backend ping RTT → the Python / Qt side of the app stalled
 * Events are batched to POST /api/diag, which appends JSON lines to <data>/diag.log.
 */
const Diag = {
    enabled: false,
    TICK_MS: 100,
    FRAME_GAP_MS: 300,   // log frame gaps above this
    DRIFT_MS: 300,       // log timer drift above this
    SFX_MS: 50,          // log a single sfx call slower than this
    AUDIO_STALL_MS: 500, // log when the audio clock lags wall time by this much
    PING_EVERY_MS: 5000,
    PING_SLOW_MS: 500,

    _queue: [],
    _timers: [],
    _rafId: null,
    _wrapped: false,
    _lastAction: null,
    _lastActionAt: 0,
    _lastSoundAt: 0,
    _audio: null,  // { wall, clock } last sample of the audio clock

    start() {
        if (this.enabled) return;
        this.enabled = true;
        this._wrapSfx();
        this._log('session_start', {
            version: document.querySelector('.home-footer')?.textContent || '',
            ua: navigator.userAgent,
            screen: `${screen.width}x${screen.height}`,
            viewport: `${innerWidth}x${innerHeight}`,
            dpr: devicePixelRatio
        });
        this._logAudioInfo('audio_info');

        // Last user action (capture phase so it's recorded before handlers run)
        this._onClick = (e) => {
            const btn = e.target.closest('button, .btn, .category-tile, .home-btn');
            this._lastAction = btn ? (btn.textContent || '').trim().slice(0, 40) : e.target.tagName;
            this._lastActionAt = performance.now();
        };
        document.addEventListener('click', this._onClick, true);

        // Environment changes that happen when a TV sleeps / switches input / changes mode
        this._onVisibility = () => this._log('visibility', { state: document.visibilityState });
        this._onResize = DOM.debounce(() => this._log('resize', {
            viewport: `${innerWidth}x${innerHeight}`, screen: `${screen.width}x${screen.height}`, dpr: devicePixelRatio
        }), 300);
        this._onDevice = () => this._logDevices('audio_devices_changed');
        document.addEventListener('visibilitychange', this._onVisibility);
        window.addEventListener('resize', this._onResize);
        if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
            navigator.mediaDevices.addEventListener('devicechange', this._onDevice);
        }

        // Timer drift + audio clock
        let lastTick = performance.now();
        this._timers.push(setInterval(() => {
            const now = performance.now();
            const drift = now - lastTick - this.TICK_MS;
            lastTick = now;
            if (drift > this.DRIFT_MS) this._log('js_blocked', { ms: Math.round(drift) });
            this._checkAudioClock(now);
        }, this.TICK_MS));

        // Frame gaps
        let lastFrame = performance.now();
        const frame = (t) => {
            const gap = t - lastFrame;
            lastFrame = t;
            if (gap > this.FRAME_GAP_MS && document.visibilityState === 'visible') {
                this._log('frame_gap', { ms: Math.round(gap) });
            }
            if (this.enabled) this._rafId = requestAnimationFrame(frame);
        };
        this._rafId = requestAnimationFrame(frame);

        // Backend round-trip (Python / Qt side) + periodic flush
        this._timers.push(setInterval(() => this._ping(), this.PING_EVERY_MS));
        this._timers.push(setInterval(() => this.flush(), 5000));
        this._onUnload = () => this.flush();
        window.addEventListener('beforeunload', this._onUnload);
    },

    stop() {
        if (!this.enabled) return;
        this._log('session_stop', {});
        this.flush();
        this.enabled = false;
        this._timers.forEach(clearInterval);
        this._timers = [];
        cancelAnimationFrame(this._rafId);
        document.removeEventListener('click', this._onClick, true);
        document.removeEventListener('visibilitychange', this._onVisibility);
        window.removeEventListener('resize', this._onResize);
        window.removeEventListener('beforeunload', this._onUnload);
        if (navigator.mediaDevices && navigator.mediaDevices.removeEventListener) {
            navigator.mediaDevices.removeEventListener('devicechange', this._onDevice);
        }
    },

    // ----- Web Audio -----

    /** Time every sound-effect call; Web Audio calls that block point at the audio device. */
    _wrapSfx() {
        if (this._wrapped || typeof GameAnimations === 'undefined') return;
        this._wrapped = true;
        for (const name of Object.keys(GameAnimations)) {
            if (!/^_?sfx|^_getAudioCtx$/.test(name) || typeof GameAnimations[name] !== 'function') continue;
            const orig = GameAnimations[name];
            GameAnimations[name] = function (...args) {
                if (!Diag.enabled) return orig.apply(this, args);
                const t0 = performance.now();
                try {
                    return orig.apply(this, args);
                } finally {
                    const ms = performance.now() - t0;
                    if (name !== '_getAudioCtx') Diag._lastSoundAt = t0;
                    if (ms > Diag.SFX_MS) Diag._log('sfx_slow', { fn: name, ms: Math.round(ms) });
                }
            };
        }
        // Context-level events (attached once the context exists)
        const origGet = GameAnimations._getAudioCtx;
        GameAnimations._getAudioCtx = function () {
            const ctx = origGet.call(this);
            if (ctx && !ctx.__diag) {
                ctx.__diag = true;
                ctx.addEventListener('statechange', () => Diag._log('audio_state', { state: ctx.state }));
                if ('onsinkchange' in ctx) ctx.addEventListener('sinkchange', () => Diag._logAudioInfo('audio_sink_changed'));
                if ('onerror' in ctx) ctx.addEventListener('error', (e) => Diag._log('audio_error', { msg: String(e && (e.message || e.type)) }));
                Diag._logAudioInfo('audio_context_created');
            }
            return ctx;
        };
    },

    _checkAudioClock(now) {
        const ctx = GameAnimations._audioCtx;
        if (!ctx || ctx.state !== 'running') { this._audio = null; return; }
        const clock = ctx.currentTime * 1000;
        if (this._audio) {
            // Compare over ~2 s windows: if the audio device stops pulling samples the
            // clock falls behind wall time (independent of whether JS was blocked).
            const wallDelta = now - this._audio.wall;
            const clockDelta = clock - this._audio.clock;
            if (wallDelta < 2000) return;
            if (wallDelta - clockDelta > this.AUDIO_STALL_MS) {
                this._log('audio_clock_stall', { lagMs: Math.round(wallDelta - clockDelta), windowMs: Math.round(wallDelta) });
            }
        }
        this._audio = { wall: now, clock };
    },

    _logAudioInfo(type) {
        const ctx = GameAnimations._audioCtx;
        if (!ctx) { this._log(type, { ctx: 'none_yet' }); return; }
        this._log(type, {
            state: ctx.state, sampleRate: ctx.sampleRate,
            baseLatency: ctx.baseLatency, outputLatency: ctx.outputLatency,
            sinkId: typeof ctx.sinkId === 'string' ? ctx.sinkId : (ctx.sinkId ? 'object' : '')
        });
    },

    async _logDevices(type) {
        try {
            const devs = await navigator.mediaDevices.enumerateDevices();
            const outs = devs.filter(d => d.kind === 'audiooutput');
            this._log(type, { outputs: outs.length, labels: outs.map(d => d.label).filter(Boolean) });
        } catch (e) {
            this._log(type, { error: String(e) });
        }
        this._logAudioInfo('audio_info');
    },

    // ----- Backend -----

    async _ping() {
        const t0 = performance.now();
        try {
            await fetch('/api/diag/ping', { cache: 'no-store' });
            const ms = performance.now() - t0;
            if (ms > this.PING_SLOW_MS) this._log('backend_slow', { ms: Math.round(ms) });
        } catch (e) {
            this._log('backend_error', { error: String(e) });
        }
    },

    _log(type, data) {
        const now = performance.now();
        const ctx = typeof GameAnimations !== 'undefined' ? GameAnimations._audioCtx : null;
        this._queue.push({
            t: new Date().toISOString(),
            type,
            ...data,
            page: location.hash,
            lastAction: this._lastAction,
            sinceActionMs: this._lastActionAt ? Math.round(now - this._lastActionAt) : null,
            sinceSoundMs: this._lastSoundAt ? Math.round(now - this._lastSoundAt) : null,
            audio: ctx ? ctx.state : 'none'
        });
        if (this._queue.length > 200) this.flush();
    },

    flush() {
        if (!this._queue.length) return;
        const events = this._queue;
        this._queue = [];
        fetch('/api/diag', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ events }),
            keepalive: true
        }).catch(() => { this._queue = events.concat(this._queue).slice(-500); });
    }
};
