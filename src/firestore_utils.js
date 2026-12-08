export function removeUndefinedFields(value) {
    if (Array.isArray(value)) {
        return value.map(item => item === undefined ? null : removeUndefinedFields(item));
    }

    if (value && Object.prototype.toString.call(value) === '[object Object]') {
        return Object.fromEntries(
            Object.entries(value)
                .filter(([, item]) => item !== undefined)
                .map(([key, item]) => [key, removeUndefinedFields(item)])
        );
    }

    return value;
}

export function normalizeGameRoom(data, documentId) {
    return { ...data, gameId: documentId };
}
