(function () {
    const scriptUrl = document.currentScript?.src;
    const COOKIE_NAME = 'henchies_local_session';
    const REMEMBER_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
    const isHttps = window.location.protocol === 'https:';

    function readSession() {
        const cookie = document.cookie
            .split('; ')
            .find(part => part.startsWith(`${COOKIE_NAME}=`));

        if (!cookie) return null;

        try {
            const value = JSON.parse(decodeURIComponent(cookie.slice(COOKIE_NAME.length + 1)));
            if (
                typeof value.username !== 'string' ||
                !value.username.trim() ||
                (value.expiresAt !== null && !Number.isSafeInteger(value.expiresAt))
            ) return null;
            if (value.expiresAt !== null && value.expiresAt <= Date.now()) {
                clearSession();
                return null;
            }
            return { username: value.username, expiresAt: value.expiresAt };
        } catch {
            return null;
        }
    }

    function setSession(username, rememberMe) {
        const expiresAt = rememberMe ? Date.now() + REMEMBER_MAX_AGE_SECONDS * 1000 : null;
        const value = encodeURIComponent(JSON.stringify({ username, expiresAt }));
        let cookie = `${COOKIE_NAME}=${value}; Path=/; SameSite=Lax`;
        if (rememberMe) cookie += `; Max-Age=${REMEMBER_MAX_AGE_SECONDS}`;
        if (isHttps) cookie += '; Secure';
        document.cookie = cookie;
    }

    function clearSession() {
        let cookie = `${COOKIE_NAME}=; Path=/; Max-Age=0; SameSite=Lax`;
        if (isHttps) cookie += '; Secure';
        document.cookie = cookie;
    }

    function loginUrl() {
        const isStudioPage = window.location.pathname.includes('/studios/');
        return new URL(isStudioPage ? '../login.html' : 'login.html', window.location.href);
    }

    function safeReturnPath(value) {
        if (!value) return null;
        try {
            const target = new URL(value, window.location.origin);
            if (
                target.origin !== window.location.origin ||
                target.pathname.endsWith('/login.html')
            ) return null;
            return `${target.pathname}${target.search}${target.hash}`;
        } catch {
            return null;
        }
    }

    function getReturnPath() {
        return safeReturnPath(new URLSearchParams(window.location.search).get('returnTo'));
    }

    function defaultAppPath() {
        const isStudioPage = window.location.pathname.includes('/studios/');
        return new URL(isStudioPage ? '../game.html' : 'game.html', window.location.href).pathname;
    }

    async function signOut() {
        if (!scriptUrl) {
            throw new Error('Could not locate Firebase Authentication module.');
        }
        const { signOutFirebaseUser } = await import(new URL('./firebase.js', scriptUrl).href);
        await signOutFirebaseUser();
        clearSession();
        window.location.replace(loginUrl().href);
    }

    window.HenchiesLocalSession = {
        getUser: () => readSession()?.username || null,
        getSessionExpiresAt: () => readSession()?.expiresAt ?? null,
        setSession,
        clearSession,
        getReturnPath,
        defaultAppPath,
        signOut,
        loginUrl
    };
})();
