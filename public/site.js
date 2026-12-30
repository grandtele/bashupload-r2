// Set the theme before loading CSS so navigation doesn't flash the light palette.
const themeKey = 'bashupload-theme';
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
let preference;
try { preference = localStorage.getItem(themeKey); } catch { /* Storage is optional. */ }
const root = document.documentElement;
root.dataset.theme = preference || (systemTheme.matches ? 'dark' : 'light');

function setupTheme() {
    const toggle = document.querySelector('button.theme');
    const render = () => {
        const dark = root.dataset.theme === 'dark';
        const icon = dark ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1"/>'
            : '<path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/>';
        toggle.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg><span>${dark ? 'Light' : 'Dark'}</span>`;
        toggle.setAttribute('aria-label', `Switch to ${dark ? 'light' : 'dark'} theme`);
    };
    render();
    toggle.addEventListener('click', () => {
        preference = root.dataset.theme === 'dark' ? 'light' : 'dark';
        root.dataset.theme = preference;
        try { localStorage.setItem(themeKey, preference); } catch { /* Keep the in-page selection. */ }
        render();
    });
    systemTheme.addEventListener('change', () => {
        if (!preference) {
            root.dataset.theme = systemTheme.matches ? 'dark' : 'light';
            render();
        }
    });
}

function enableCopy(button, source) {
    const label = button.textContent;
    button.insertAdjacentHTML('afterbegin', '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V3H3v12h2"/></svg>');
    button.setAttribute('aria-live', 'polite');
    let reset;
    button.addEventListener('click', async () => {
        const range = document.createRange();
        range.selectNodeContents(source);
        const select = () => {
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
        };
        try {
            if (navigator.clipboard) await navigator.clipboard.writeText(source.textContent);
            else {
                select();
                if (!document.execCommand('copy')) throw new Error();
                window.getSelection().removeAllRanges();
            }
            button.lastChild.textContent = 'Copied!';
        } catch {
            select();
            button.lastChild.textContent = 'Copy manually';
        }
        clearTimeout(reset);
        reset = setTimeout(() => { button.lastChild.textContent = label; }, 2000);
    });
}

function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${Number((bytes / 1024 ** i).toFixed(2))} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][i]}`;
}

function formatDuration(seconds) {
    const units = { day: 86400, hour: 3600, minute: 60, second: 1 };
    for (const [name, length] of Object.entries(units)) {
        if (seconds % length === 0) {
            const count = seconds / length;
            return `${count} ${name}${count === 1 ? '' : 's'}`;
        }
    }
}

async function fetchServerConfig() {
    const response = await fetch('/api/config');
    if (!response.ok) throw new Error('Could not load server settings.');
    return response.json();
}
const settings = fetchServerConfig().catch(() => null);

document.addEventListener('DOMContentLoaded', async () => {
    setupTheme();
    document.querySelectorAll('.upload-url').forEach(el => { el.textContent = location.origin; });
    document.querySelectorAll('.terminal').forEach(terminal => {
        const button = terminal.querySelector('button');
        enableCopy(button, terminal.querySelector('.command'));
        terminal.querySelector('code').addEventListener('click', () => {
            if (window.getSelection().isCollapsed) button.click();
        });
    });
    const config = await settings;
    if (!config) return;
    const expiry = formatDuration(config.maxAgeForMultiDownload);
    const limits = {
        'data-file-limit': formatBytes(config.maxUploadSize),
        'data-expiry-limit': config.allowLifetimeOverMaxAge ? '' : `Maximum: ${expiry}`,
        'data-expiry-note': config.allowLifetimeOverMaxAge ? '' : `The maximum lifetime is ${expiry}.`,
        'data-cleanup': config.noCleanup ? 'Your administrator manages cleanup of unused links.'
            : `Unused one-time files are scheduled for cleanup after ${formatDuration(config.maxAge)}.`,
    };
    for (const [attribute, value] of Object.entries(limits)) {
        document.querySelectorAll(`[${attribute}]`).forEach(el => { el.textContent = value; });
    }
    if (config.needPassword) {
        document.querySelector('[data-password-required]')?.removeAttribute('hidden');
        document.querySelectorAll('[data-auth]').forEach(el => { el.textContent = ' -H "Authorization: $BASHUPLOAD_PASSWORD"'; });
    }
    if (/^[\w.+-]+@[\w.-]+$/.test(config.contactEmail)) {
        const admin = document.querySelector('[data-admin]');
        if (admin) {
            const email = document.createElement('a');
            email.href = `mailto:${config.contactEmail}`;
            email.textContent = config.contactEmail;
            admin.replaceWith(email);
        }
        document.querySelectorAll('a[data-contact]').forEach(el => {
            el.setAttribute('href', `mailto:${config.contactEmail}`);
        });
    }
});
