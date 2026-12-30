const uploadContainer = document.getElementById('uploadContainer');
const uploadStatus = document.getElementById('uploadStatus');
const progressBar = /** @type {HTMLProgressElement} */ (document.getElementById('progressBar'));
const fileList = document.getElementById('fileList');
const fileInput = /** @type {HTMLInputElement} */ (document.getElementById('fileInput'));
const passwordInput = /** @type {HTMLInputElement} */ (document.getElementById('passwordInput'));
const usePassword = /** @type {HTMLInputElement} */ (document.getElementById('usePassword'));
const useExpiration = /** @type {HTMLInputElement} */ (document.getElementById('useExpiration'));
const expirationInput = /** @type {HTMLInputElement} */ (document.getElementById('expirationInput'));
const expirationUnit = /** @type {HTMLSelectElement} */ (document.getElementById('expirationUnit'));
const textInput = /** @type {HTMLTextAreaElement} */ (document.getElementById('textInput'));
const optionsBtn = document.getElementById('optionsBtn');
const optionsPanel = document.getElementById('optionsPanel');
const fileModeBtn = document.getElementById('fileModeBtn');
const textModeBtn = document.getElementById('textModeBtn');

function switchUploadMode(fileMode) {
    uploadContainer.hidden = !fileMode;
    document.getElementById('textUploadContainer').hidden = fileMode;
    fileModeBtn.setAttribute('aria-pressed', String(fileMode));
    textModeBtn.setAttribute('aria-pressed', String(!fileMode));
    if (!fileMode) textInput.focus();
}
fileModeBtn.addEventListener('click', () => switchUploadMode(true));
textModeBtn.addEventListener('click', () => switchUploadMode(false));

function showOptions(open) {
    optionsPanel.hidden = !open;
    optionsBtn.setAttribute('aria-expanded', String(open));
}

function updateOptions() {
    document.getElementById('passwordContainer').hidden = !usePassword.checked;
    document.getElementById('expirationContainer').hidden = !useExpiration.checked;
    optionsBtn.classList.toggle('configured', usePassword.checked || useExpiration.checked);
}
optionsBtn.addEventListener('click', () => showOptions(optionsPanel.hidden));
usePassword.addEventListener('change', () => {
    updateOptions();
    if (usePassword.checked) passwordInput.focus();
    else passwordInput.value = '';
});
useExpiration.addEventListener('change', updateOptions);

settings.then(config => {
    if (!config) return;
    document.getElementById('maxFileSizeInfo').textContent = `Up to ${formatBytes(config.maxUploadSize)} per file`;
    if (config.needPassword) {
        usePassword.checked = true;
        usePassword.disabled = true;
        document.getElementById('passwordLabel').textContent = 'Server password required';
        document.getElementById('passwordNotice').textContent = 'Enter the shared server password to upload and download files.';
        passwordInput.required = true;
        showOptions(true);
    }
    updateOptions();
});

uploadContainer.addEventListener('click', () => fileInput.click());
uploadContainer.addEventListener('dragover', event => {
    event.preventDefault();
    uploadContainer.classList.add('dragging');
});
uploadContainer.addEventListener('dragleave', event => {
    if (!uploadContainer.contains(/** @type {Node} */ (event.relatedTarget))) uploadContainer.classList.remove('dragging');
});
uploadContainer.addEventListener('drop', event => {
    event.preventDefault();
    uploadContainer.classList.remove('dragging');
    handleFiles(event.dataTransfer.files);
});
fileInput.addEventListener('change', () => {
    handleFiles(fileInput.files);
    fileInput.value = '';
});

async function handleFiles(files) {
    for (const file of Array.from(files)) await upload(file);
}

document.getElementById('uploadTextBtn').addEventListener('click', async () => {
    const text = textInput.value;
    if (!text.trim()) return showStatus('Please enter text to share.', 'error');
    const success = await upload(new File([text], 'text.txt', { type: 'text/plain' }), true);
    if (success && textInput.value === text) textInput.value = '';
});

function showStatus(message, type) {
    uploadStatus.textContent = message;
    uploadStatus.className = type;
}

function addFileToList(fileName, response, passwordRequired) {
    const [url, ...notes] = response.trim().split('\n');
    if (!/^https?:\/\//.test(url)) throw new Error('Missing download URL.');
    const item = document.createElement('div');
    item.className = 'file-item';
    const warning = document.createElement('small');
    warning.textContent = notes.join(' ').trim();
    if (passwordRequired) warning.append(' A password is required to download this file.');
    const name = document.createElement('strong');
    name.textContent = fileName;
    const link = document.createElement('a');
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = url;
    const copy = document.createElement('button');
    copy.className = 'copy';
    copy.textContent = 'Copy URL';
    enableCopy(copy, link);
    item.append(name, link, copy, warning);
    fileList.append(item);
}

async function upload(file, text = false) {
    const config = await settings;
    if (!config) {
        showStatus('Could not load upload settings. Refresh the page to try again.', 'error');
        return false;
    }
    if (file.size > config.maxUploadSize) {
        showStatus(`${file.name} exceeds the ${formatBytes(config.maxUploadSize)} limit.`, 'error');
        return false;
    }
    const headers = {};
    if (usePassword.checked || config.needPassword) {
        if (!passwordInput.value.trim()) {
            showStatus('Enter the server password.', 'error');
            showOptions(true);
            passwordInput.focus();
            return false;
        }
        headers.Authorization = passwordInput.value;
    }
    if (useExpiration.checked) {
        const seconds = expirationInput.valueAsNumber * Number(expirationUnit.value);
        if (!Number.isSafeInteger(seconds) || seconds <= 0) {
            showStatus('Enter a positive expiration time in whole seconds.', 'error');
            showOptions(true);
            expirationInput.focus();
            return false;
        }
        headers['X-Expiration-Seconds'] = seconds;
    }
    const progress = bytes => { progressBar.value = bytes / (file.size || 1); };
    progress(0);
    progressBar.hidden = false;
    showStatus(`Uploading ${file.name}…`, 'uploading');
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
        progressBar.hidden = true;
    }
}
