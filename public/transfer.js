// Use XHR for upload progress. Retry transient failures only when resending data is safe.
function uploadRequest(method, path, headers, body, progress) {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open(method, path);
        for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, String(value));
        if (progress) xhr.upload.onprogress = event => progress(event.loaded);
        xhr.onload = () => resolve(xhr);
        xhr.onerror = () => reject(new Error('Network error. Check your connection.'));
        xhr.onabort = () => reject(new Error('Upload cancelled.'));
        xhr.send(body);
    });
}

async function sendUpload(method, path, headers, body, progress = null) {
    const errors = {
        401: 'Check the server password.',
        404: 'Upload session unavailable. Start the upload again.',
        413: 'The request exceeds the server or proxy size limit (HTTP 413).',
        429: 'Too many uploads. Try again later.',
    };
    const attempts = method === 'PUT' && path.startsWith('/api/multipart/') ? 3 : 1;
    for (let i = 0; i < attempts; i++) {
        let response;
        try {
            response = await uploadRequest(method, path, headers, body, progress);
        } catch (error) {
            if (i + 1 === attempts) throw error;
        }
        if (response) {
            const status = response.status;
            if (status >= 200 && status < 300) return response.responseText;
            if (status < 500 || i + 1 === attempts) {
                throw new Error(errors[status] || `The server returned HTTP ${status}.`);
            }
        }
        await new Promise(resolve => setTimeout(resolve, 1000 * 2 ** i));
    }
}

async function uploadMultipart(file, headers, progress) {
    const root = '/api/multipart';
    const session = await sendUpload('POST', root, {
        ...headers, 'X-Upload-Size': file.size, 'Content-Type': file.type || 'application/octet-stream',
    }, null);
    const [token, size] = session.trim().split(' ');
    const partSize = Number(size);
    if (!/^[0-9a-f]{32}$/.test(token) || !Number.isSafeInteger(partSize) || partSize <= 0) {
        throw new Error('Invalid upload session.');
    }
    const sessionHeaders = { ...headers, 'X-Upload-Token': token };
    const tags = [];
    try {
        for (let offset = 0; offset < file.size; offset += partSize) {
            const chunk = file.slice(offset, offset + partSize);
            const etag = await sendUpload('PUT', `${root}/${tags.length + 1}`, sessionHeaders, chunk,
                loaded => progress(offset + loaded));
            tags.push(etag.trim());
        }
        return await sendUpload('POST', `${root}/complete`, sessionHeaders, tags.join('\n'));
    } catch (error) {
        await sendUpload('DELETE', root, sessionHeaders, null).catch(() => {});
        throw error;
    }
}
