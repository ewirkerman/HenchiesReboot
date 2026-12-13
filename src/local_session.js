(function () {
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
            return typeof value.username === 'string' && value.username.trim()
                ? { username: value.username }
                : null;
        } catch {
            return null;
        }
    }

    function setSession(username, rememberMe) {
        const value = encodeURIComponent(JSON.stringify({ username }));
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

    function isLoginPage() {
        return window.location.pathname.endsWith('/login.html');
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

    function signOut() {
        clearSession();
        window.location.replace(loginUrl().href);
    }

    window.HenchiesLocalSession = {
        getUser: () => readSession()?.username || null,
        setSession,
        clearSession,
        getReturnPath,
        defaultAppPath,
        signOut
    };

    const session = readSession();
    if (isLoginPage()) {
        const forceGoogleSignIn = new URLSearchParams(window.location.search).get('googleSignIn') === '1';
        if (session && !forceGoogleSignIn) {
            window.location.replace(getReturnPath() || defaultAppPath());
        }
        return;
    }

    if (!session) {
        const destination = loginUrl();
        destination.searchParams.set(
            'returnTo',
            `${window.location.pathname}${window.location.search}${window.location.hash}`
        );
        window.location.replace(destination.href);
        return;
    }

    document.documentElement.style.visibility = 'visible';
})();
