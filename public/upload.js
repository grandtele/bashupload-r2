const uploadContainer = document.getElementById('uploadContainer');
const uploadStatus = document.getElementById('uploadStatus');
const progressBar = document.getElementById('progressBar');
const progressFill = document.getElementById('progressFill');
const fileList = document.getElementById('fileList');
const passwordInput = /** @type {HTMLInputElement} */ (document.getElementById('passwordInput'));
const usePassword = /** @type {HTMLInputElement} */ (document.getElementById('usePassword'));
const useExpiration = /** @type {HTMLInputElement} */ (document.getElementById('useExpiration'));
const setExpirationBtn = document.getElementById('setExpirationBtn');
const textInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('textInput'));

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
    if (!response.ok) throw new Error('Could not load upload settings.');
    const config = await response.json();
    const maxSize = formatBytes(config.maxUploadSize);
    document.getElementById('maxFileSizeInfo').textContent = `Max: ${maxSize}`;
    document.getElementById('maxFileSizeFeature').textContent = `Supports files up to ${maxSize}`;
    document.getElementById('maxExpirationInfo').textContent = `💡 Maximum allowed: ${formatDuration(config.maxAgeForMultiDownload)}`;
    if (config.needPassword) {
        usePassword.checked = true;
        usePassword.disabled = true;
        usePassword.closest('label').classList.add('disabled');
        document.getElementById('passwordLabel').textContent = 'Server password required';
        document.getElementById('passwordContainer').style.display = 'block';
        document.getElementById('passwordNotice').textContent = 'Enter the server password to upload and download files.';
        passwordInput.setAttribute('aria-required', 'true');
    }
    return config;
}

// The script runs after the form. Wait for its settings before selecting an upload method.
const settings = fetchServerConfig().catch(() => {
    showStatus('Could not load upload settings. Refresh the page to try again.', 'error');
    return null;
});

document.querySelectorAll('.upload-url').forEach(element => {
    element.textContent = window.location.origin;
});

function switchUploadMode(mode) {
    const fileMode = mode === 'file';
    uploadContainer.style.display = fileMode ? 'block' : 'none';
    document.getElementById('textUploadContainer').style.display = fileMode ? 'none' : 'block';
    document.getElementById('fileModeBtn').classList.toggle('active', fileMode);
    document.getElementById('textModeBtn').classList.toggle('active', !fileMode);
}

usePassword.addEventListener('change', () => {
    document.getElementById('passwordContainer').style.display = usePassword.checked ? 'block' : 'none';
    if (usePassword.checked) passwordInput.focus();
    else passwordInput.value = '';
});
passwordInput.addEventListener('input', () => {
    const filled = Boolean(passwordInput.value.trim());
    passwordInput.style.borderColor = filled ? '#28a745' : '#ddd';
    passwordInput.style.boxShadow = filled ? '0 0 0 2px rgba(40, 167, 69, 0.1)' : 'none';
});
useExpiration.addEventListener('change', () => {
    document.getElementById('expirationContainer').style.display = useExpiration.checked ? 'block' : 'none';
});
setExpirationBtn.addEventListener('click', () => {
    const value = /** @type {HTMLInputElement} */ (document.getElementById('expirationInput')).valueAsNumber;
    const unit = /** @type {HTMLSelectElement} */ (document.getElementById('expirationUnit')).value;
    const seconds = value * { seconds: 1, minutes: 60, hours: 3600, days: 86400 }[unit];
    if (!Number.isSafeInteger(seconds) || seconds <= 0) {
        showStatus('Enter a positive expiration time.', 'error');
        return;
    }
    setExpirationBtn.dataset.expirationSeconds = String(seconds);
    const result = document.getElementById('expirationResult');
    result.style.display = 'block';
    setTimeout(() => { result.style.display = 'none'; }, 2000);
});

uploadContainer.addEventListener('dragover', event => {
    event.preventDefault();
    uploadContainer.classList.add('dragging');
});
uploadContainer.addEventListener('dragleave', () => uploadContainer.classList.remove('dragging'));
uploadContainer.addEventListener('drop', event => {
    event.preventDefault();
    uploadContainer.classList.remove('dragging');
    handleFiles(event.dataTransfer.files);
});

function handleFileSelect(event) {
    handleFiles(event.target.files);
    event.target.value = '';
}

async function handleFiles(files) {
    for (const file of Array.from(files)) await upload(file);
}

async function handleTextUpload() {
    const text = textInput.value.trim();
    if (!text) return showStatus('Please enter text to share.', 'error');
    if (await upload(new File([text], 'text.txt', { type: 'text/plain' }), true)) textInput.value = '';
}

function showStatus(message, type) {
    uploadStatus.textContent = message;
    uploadStatus.className = 'upload-status ' + type;
    uploadStatus.style.display = 'block';
}

function addFileToList(fileName, response, passwordRequired) {
    const [url, ...notes] = response.trim().split('\n');
    if (!/^https?:\/\//.test(url)) throw new Error('Missing download URL.');
    const item = document.createElement('div');
    item.className = 'file-item';
    const warning = document.createElement('div');
    warning.style.color = '#ff6b35';
    warning.style.fontSize = '12px';
    warning.textContent = notes.join(' ').trim();
    if (passwordRequired) warning.append(' A password is required to download this file.');
    const fileUrl = document.createElement('span');
    fileUrl.className = 'file-url';
    const name = document.createElement('strong');
    name.textContent = fileName;
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = url;
    fileUrl.append(name, ' ', link);
    const copy = document.createElement('button');
    copy.className = 'copy-button';
    copy.textContent = 'Copy URL';
    copy.onclick = async () => {
        try {
            if (navigator.clipboard) await navigator.clipboard.writeText(url);
            else {
                const input = document.createElement('textarea');
                input.value = url;
                document.body.append(input);
                input.select();
                const copied = document.execCommand('copy');
                input.remove();
                if (!copied) throw new Error();
            }
            copy.textContent = 'Copied!';
            setTimeout(() => { copy.textContent = 'Copy URL'; }, 2000);
        } catch {
            showStatus('Unable to copy. Select and copy the URL manually.', 'error');
        }
    };
    item.append(warning, fileUrl, copy);
    fileList.append(item);
}

async function upload(file, text = false) {
    const config = await settings;
    if (!config) return false;
    if (file.size > config.maxUploadSize) {
        showStatus(`${file.name} exceeds the ${formatBytes(config.maxUploadSize)} limit.`, 'error');
        return false;
    }
    const headers = {};
    if (usePassword.checked || config.needPassword) {
        if (!passwordInput.value.trim()) {
            showStatus('Enter the server password.', 'error');
            passwordInput.focus();
            return false;
        }
        headers.Authorization = passwordInput.value;
    }
    if (useExpiration.checked) headers['X-Expiration-Seconds'] = setExpirationBtn.dataset.expirationSeconds || '3600';
    const progress = bytes => { progressFill.style.width = `${100 * bytes / (file.size || 1)}%`; };
    progress(0);
    progressBar.style.display = 'block';
    showStatus(`Uploading ${file.name}...`, 'uploading');
    try {
        const response = file.size > config.partSize
            ? await uploadMultipart(file, headers, progress)
            : await sendUpload(text ? 'POST' : 'PUT', '/', headers, file, progress);
        addFileToList(file.name, response, config.needPassword);
        showStatus(`${text ? 'Text' : file.name} uploaded successfully.`, 'success');
        return true;
    } catch (error) {
        showStatus(`Failed to upload ${file.name}. ${error.message}`, 'error');
        return false;
    } finally {
        progressBar.style.display = 'none';
    }
}
