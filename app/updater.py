"""
Auto-update — check GitHub Releases, download + stage the new build, then swap files.

Flow (frozen build only):
  1. check_for_update()      → latest release + its '*-win64.zip' asset
  2. download_and_stage()    → background job: download, verify, extract to a staging dir
  3. launch_applier()        → start the NEW exe from staging with
                               `--apply-update <install_dir> <old_pid>`, then the app quits
  4. apply_update()          → (runs in the new exe) wait for the old process, move the old
                               files to <install_dir>/.update_backup, copy the new ones in,
                               roll back on any error, relaunch
  5. cleanup_after_update()  → (next normal start) delete the backup + staging dir

User data (%APPDATA%/GuessThePicture) is never touched.
Testing hook: GTP_UPDATE_FEED=<url> replaces the GitHub API URL (file:// works).
"""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile


GITHUB_REPO = "iskylloz/guess_game"
APP_DIR_NAME = "GuessThePicture"          # top folder inside the release ZIP
EXE_NAME = "GuessThePicture.exe"
BUNDLE_ITEMS = (EXE_NAME, "_internal")    # what a onedir build consists of
BACKUP_DIR = ".update_backup"
USER_AGENT = "GuessThePicture-updater"


# --- Paths ---

def is_frozen():
    return getattr(sys, 'frozen', False)


def install_dir():
    """Folder containing the running exe (None when running from source)."""
    return os.path.dirname(sys.executable) if is_frozen() else None


def staging_root():
    return os.path.join(tempfile.gettempdir(), 'GuessThePicture-update')


def _log_path():
    base = os.environ.get('APPDATA', os.path.expanduser('~'))
    folder = os.path.join(base, 'GuessThePicture')
    os.makedirs(folder, exist_ok=True)
    return os.path.join(folder, 'update.log')


def log(msg):
    try:
        with open(_log_path(), 'a', encoding='utf-8') as f:
            f.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} [pid {os.getpid()}] {msg}\n")
    except OSError:
        pass


def can_self_update():
    """Frozen build whose install folder is writable (not e.g. Program Files)."""
    folder = install_dir()
    if not folder or not os.path.isfile(os.path.join(folder, EXE_NAME)):
        return False
    probe = os.path.join(folder, '.write_test')
    try:
        with open(probe, 'w') as f:
            f.write('x')
        os.remove(probe)
        return True
    except OSError:
        return False


# --- 1. Check ---

def _parse_version(v):
    """Parse '1.2.3' into (1, 2, 3) tuple for comparison."""
    try:
        return tuple(int(x) for x in v.split("."))
    except (ValueError, AttributeError):
        return (0,)


def check_for_update(current_version):
    """
    Check GitHub for a newer release.
    Returns dict { available, latest, url, notes, asset_url, asset_size, can_install }
    or None on error.
    """
    api_url = os.environ.get('GTP_UPDATE_FEED') or \
        f"https://api.github.com/repos/{GITHUB_REPO}/releases/latest"
    req = urllib.request.Request(api_url, headers={
        "Accept": "application/vnd.github.v3+json", "User-Agent": USER_AGENT})

    try:
        with urllib.request.urlopen(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, json.JSONDecodeError, ValueError):
        return None

    latest = data.get("tag_name", "").lstrip("v")
    if not latest:
        return None

    if _parse_version(latest) <= _parse_version(current_version):
        return {"available": False, "latest": latest}

    asset = next((a for a in data.get("assets", [])
                  if a.get("name", "").lower().endswith("-win64.zip")), None)
    return {
        "available": True,
        "latest": latest,
        "url": data.get("html_url", ""),
        "notes": data.get("body", ""),
        "asset_url": asset.get("browser_download_url") if asset else None,
        "asset_size": asset.get("size") if asset else None,
        "can_install": bool(asset) and can_self_update(),
    }


# --- 2. Download + stage (background job) ---

def download_and_stage(info, job):
    """
    Download the release ZIP, verify it and extract it to a staging folder.
    Updates `job` (dict) in place; sets job['staged_dir'] on success.
    """
    version = info['latest']
    root = os.path.join(staging_root(), version)
    if os.path.exists(root):
        shutil.rmtree(root, ignore_errors=True)
    os.makedirs(root, exist_ok=True)
    zip_path = os.path.join(root, 'update.zip')
    expected = info.get('asset_size') or 0
    log(f"download v{version} from {info['asset_url']} ({expected} bytes)")

    # Download (0 → 85%)
    job['step'] = 'Téléchargement…'
    req = urllib.request.Request(info['asset_url'], headers={"User-Agent": USER_AGENT})
    done = 0
    with urllib.request.urlopen(req, timeout=30) as resp, open(zip_path, 'wb') as out:
        total = expected or int(resp.headers.get('Content-Length') or 0)
        job['total'] = round(total / (1024 * 1024)) if total else 0
        while True:
            chunk = resp.read(1024 * 1024)
            if not chunk:
                break
            out.write(chunk)
            done += len(chunk)
            job['processed'] = round(done / (1024 * 1024))
            if total:
                job['progress'] = int(done / total * 85)

    if expected and done != expected:
        raise ValueError(f'Téléchargement incomplet ({done} / {expected} octets)')

    # Verify (85 → 92%)
    job['step'] = 'Vérification de l’archive…'
    job['progress'] = 86
    with zipfile.ZipFile(zip_path) as zf:
        bad = zf.testzip()
        if bad:
            raise ValueError(f'Archive corrompue ({bad})')
        names = zf.namelist()
        if f'{APP_DIR_NAME}/{EXE_NAME}' not in names:
            raise ValueError('Archive inattendue : exécutable introuvable')

        # Extract (92 → 100%)
        job['step'] = 'Extraction…'
        job['progress'] = 92
        extract_to = os.path.join(root, 'staged')
        for name in names:
            parts = name.replace('\\', '/').split('/')
            if name.startswith(('/', '\\')) or ':' in name or '..' in parts:
                raise ValueError(f'Chemin invalide dans l’archive : {name}')
        zf.extractall(extract_to)

    os.remove(zip_path)
    staged = os.path.join(extract_to, APP_DIR_NAME)

    # The staged build must really be the announced version
    staged_version = _read_bundle_version(staged)
    if staged_version and staged_version != version:
        raise ValueError(f'Version inattendue dans l’archive ({staged_version})')

    job['staged_dir'] = staged
    job['progress'] = 100
    job['step'] = 'Prêt à installer'
    log(f"staged v{version} in {staged}")


def _read_bundle_version(bundle_dir):
    """Read VERSION from <bundle>/_internal/version.py without importing it."""
    path = os.path.join(bundle_dir, '_internal', 'version.py')
    try:
        ns = {}
        with open(path, encoding='utf-8') as f:
            exec(f.read(), ns)
        return ns.get('VERSION')
    except (OSError, SyntaxError):
        return None


# --- 3. Hand over to the new exe ---

def launch_applier(staged_dir):
    """Start the staged exe in apply mode. The caller must then quit the app."""
    exe = os.path.join(staged_dir, EXE_NAME)
    target = install_dir()
    if not os.path.isfile(exe) or not target:
        raise ValueError('Mise à jour non préparée')
    log(f"launch applier {exe} → {target}")
    flags = 0
    if os.name == 'nt':
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen([exe, '--apply-update', target, str(os.getpid())],
                     cwd=staged_dir, creationflags=flags, close_fds=True)


# --- 4. Apply (runs inside the NEW exe, before any GUI is created) ---

def _wait_for_pid(pid, timeout=60):
    """Wait until process `pid` has exited. Returns True if it did."""
    if os.name != 'nt':
        return True
    import ctypes
    SYNCHRONIZE = 0x00100000
    kernel32 = ctypes.windll.kernel32
    handle = kernel32.OpenProcess(SYNCHRONIZE, False, pid)
    if not handle:
        return True  # already gone
    try:
        return kernel32.WaitForSingleObject(handle, int(timeout * 1000)) == 0  # WAIT_OBJECT_0
    finally:
        kernel32.CloseHandle(handle)


def _retry(fn, what, attempts=20, delay=0.5):
    """Retry file operations that can hit transient locks (exiting process, antivirus)."""
    for i in range(attempts):
        try:
            return fn()
        except OSError as e:
            if i == attempts - 1:
                raise
            log(f"retry {what}: {e}")
            time.sleep(delay)


def _launch(exe):
    flags = 0
    if os.name == 'nt':
        flags = subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen([exe], cwd=os.path.dirname(exe), creationflags=flags, close_fds=True)


def apply_update(target_dir, old_pid):
    """
    Replace the app in `target_dir` with the bundle this exe belongs to.
    Old files are moved to <target>/.update_backup first and restored on any failure.
    Returns a process exit code.
    """
    source_dir = os.path.dirname(sys.executable)
    backup = os.path.join(target_dir, BACKUP_DIR)
    log(f"apply: {source_dir} → {target_dir} (waiting for pid {old_pid})")

    if not _wait_for_pid(old_pid):
        log("apply aborted: old process still running")
        return 1

    if os.path.exists(backup):
        shutil.rmtree(backup, ignore_errors=True)
    os.makedirs(backup, exist_ok=True)

    moved = []
    try:
        # Move old files aside (same volume → renames, fast and reversible)
        for item in BUNDLE_ITEMS:
            src = os.path.join(target_dir, item)
            if os.path.exists(src):
                _retry(lambda: os.replace(src, os.path.join(backup, item)), f'backup {item}')
                moved.append(item)

        # Copy the new build in
        _retry(lambda: shutil.copytree(os.path.join(source_dir, '_internal'),
                                       os.path.join(target_dir, '_internal')), 'copy _internal')
        _retry(lambda: shutil.copy2(os.path.join(source_dir, EXE_NAME),
                                    os.path.join(target_dir, EXE_NAME)), 'copy exe')
    except Exception as e:
        log(f"apply FAILED: {e!r} — rolling back")
        for item in BUNDLE_ITEMS:
            partial = os.path.join(target_dir, item)
            if item in moved and os.path.exists(partial):
                if os.path.isdir(partial):
                    shutil.rmtree(partial, ignore_errors=True)
                else:
                    try:
                        os.remove(partial)
                    except OSError:
                        pass
        for item in moved:
            try:
                _retry(lambda: os.replace(os.path.join(backup, item), os.path.join(target_dir, item)),
                       f'restore {item}')
            except OSError as e2:
                log(f"restore {item} FAILED: {e2!r} (copy left in {backup})")
        try:
            with open(os.path.join(backup, 'failed.txt'), 'w', encoding='utf-8') as f:
                f.write(f'{e}')
        except OSError:
            pass
        try:
            _launch(os.path.join(target_dir, EXE_NAME))
        except OSError:
            pass
        return 1

    with open(os.path.join(backup, 'applied.txt'), 'w', encoding='utf-8') as f:
        f.write(_read_bundle_version(source_dir) or '?')
    log("apply OK, relaunching")
    _launch(os.path.join(target_dir, EXE_NAME))
    return 0


# --- 5. Cleanup on the next normal start ---

def cleanup_after_update():
    """
    Called at startup of a frozen build. If this start follows an update attempt,
    returns {'installed': version} or {'failed': reason}; otherwise None.
    Then removes the backup + staging files in the background.
    """
    folder = install_dir()
    if not folder:
        return None
    backup = os.path.join(folder, BACKUP_DIR)
    result = None
    for name, key in (('applied.txt', 'installed'), ('failed.txt', 'failed')):
        marker = os.path.join(backup, name)
        if os.path.isfile(marker):
            try:
                with open(marker, encoding='utf-8') as f:
                    result = {key: f.read().strip() or '?'}
                os.remove(marker)  # report only once
            except OSError:
                pass

    def remove_leftovers():
        # Delay: the applier process (running from staging) may still be exiting
        time.sleep(5)
        if os.path.isdir(backup):
            shutil.rmtree(backup, ignore_errors=True)
            log(f"cleanup: removed backup (result {result})")
        if os.path.isdir(staging_root()):
            shutil.rmtree(staging_root(), ignore_errors=True)

    import threading
    threading.Thread(target=remove_leftovers, daemon=True).start()
    return result
