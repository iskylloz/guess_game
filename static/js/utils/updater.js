/**
 * Auto-update UI — startup notice, manual check, download progress, restart.
 * Backend: /api/update-check, /api/update/install, /api/update/progress/<id>, /api/update/apply.
 */
const Updater = {
    info: null,
    _noticeShown: false,

    /** Startup check (called once, a few seconds after launch). */
    async checkOnStartup() {
        try {
            const info = await API.get('/api/update-check');
            const res = info.update_result;
            if (res && res.installed) {
                DOM.toast(`Mise à jour vers v${res.installed} installée !`, 'success', 6000);
            } else if (res && res.failed) {
                DOM.toast('La mise à jour a échoué, la version actuelle a été conservée.', 'error', 10000,
                          info.url ? this._fallback(info) : null);
            }
            if (info.available) {
                this.info = info;
                this.maybeShowNotice();
            }
        } catch (_) {}
    },

    /** Never interrupt a game in progress: the notice waits until the player leaves #/game/play. */
    maybeShowNotice() {
        if (!this.info || this._noticeShown) return;
        if (location.hash.startsWith('#/game/play')) return;
        this._noticeShown = true;
        DOM.toast(`Nouvelle version v${this.info.latest} disponible !`, 'info', 0, this._action(this.info));
    },

    /** Manual check from the settings. */
    async checkNow() {
        let info;
        try {
            info = await API.get('/api/update-check?refresh=1');
        } catch (err) {
            DOM.toast(`Vérification impossible : ${err.message}`, 'error');
            return;
        }
        if (info.error) {
            DOM.toast(`Vérification impossible : ${info.error}`, 'error');
        } else if (!info.available) {
            DOM.toast(`Vous avez la dernière version (v${info.current}).`, 'success');
        } else {
            this.info = info;
            if (info.can_install) this.install(info);
            else DOM.toast(`Nouvelle version v${info.latest} disponible !`, 'info', 0, this._action(info));
        }
    },

    _action(info) {
        return info.can_install
            ? { label: 'Installer', onClick: () => this.install(info) }
            : { label: 'Télécharger', onClick: () => window.open(info.url) };
    },

    async install(info) {
        const sizeMB = info.asset_size ? ` (${Math.round(info.asset_size / 1048576)} MB)` : '';
        const ok = await DOM.confirm(
            `Télécharger et installer la version v${info.latest}${sizeMB} ? ` +
            'L\'application redémarrera automatiquement. Vos questions et réglages sont conservés.',
            '⬇️ Mise à jour'
        );
        if (!ok) return;

        let job;
        try {
            job = await API.post('/api/update/install', {});
        } catch (err) {
            DOM.toast(`Échec de la mise à jour : ${err.message}`, 'error', 8000, this._fallback(info));
            return;
        }

        ImportExport.showJobProgressModal({
            jobId: job.job_id,
            progressUrl: '/api/update/progress/',
            title: `⬇️ Mise à jour v${info.latest}…`,
            unit: 'MB',
            onDone: () => this._askRestart(job.job_id, info),
            onError: (msg) => DOM.toast(`Échec de la mise à jour : ${msg}`, 'error', 8000, this._fallback(info))
        });
    },

    async _askRestart(jobId, info) {
        const ok = await DOM.confirm(
            `La version v${info.latest} est prête. Redémarrer maintenant pour l'installer ?`,
            '✅ Mise à jour prête'
        );
        if (ok) {
            this.apply(jobId, info);
        } else {
            DOM.toast('Mise à jour prête.', 'info', 0, { label: 'Redémarrer', onClick: () => this.apply(jobId, info) });
        }
    },

    async apply(jobId, info) {
        try {
            await API.post('/api/update/apply', { job_id: jobId });
            DOM.toast('Installation de la mise à jour, redémarrage…', 'info', 0);
        } catch (err) {
            DOM.toast(`Échec de la mise à jour : ${err.message}`, 'error', 8000, this._fallback(info));
        }
    },

    _fallback(info) {
        return { label: 'Page de téléchargement', onClick: () => window.open(info.url) };
    }
};
