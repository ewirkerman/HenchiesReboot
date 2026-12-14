import {
    fetchAccountProfile,
    getFirebaseCurrentUser,
    signOutFirebaseUser
} from './firebase.js';

const currentUrl = new URL(window.location.href);
const isProfilePage = currentUrl.pathname.endsWith('/profile.html');
const MAX_TIMEOUT_MS = 2_147_483_647;

function scheduleSessionExpiry(expiresAt) {
    const remaining = expiresAt - Date.now();
    if (remaining > MAX_TIMEOUT_MS) {
        window.setTimeout(() => scheduleSessionExpiry(expiresAt), MAX_TIMEOUT_MS);
        return;
    }
    if (remaining > 0) {
        window.setTimeout(() => scheduleSessionExpiry(expiresAt), remaining);
        return;
    }

    window.HenchiesLocalSession.signOut().catch(error => {
        console.error('[AUTH] Could not expire remembered session:', error);
        window.HenchiesLocalSession.clearSession();
        redirectToLogin();
    });
}

function redirectToLogin() {
    const prefix = currentUrl.pathname.includes('/studios/') ? '../' : './';
    const loginUrl = new URL(`${prefix}login.html`, window.location.href);
    loginUrl.searchParams.set(
        'returnTo',
        `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
    );
    window.location.replace(loginUrl.href);
}

function redirectToProfile() {
    const prefix = currentUrl.pathname.includes('/studios/') ? '../' : './';
    const profileUrl = new URL(`${prefix}profile.html`, window.location.href);
    profileUrl.searchParams.set(
        'returnTo',
        `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
    );
    window.location.replace(profileUrl.href);
}

try {
    const user = await getFirebaseCurrentUser();
    const localSession = window.HenchiesLocalSession;
    const sessionUser = localSession?.getUser();
    if (!sessionUser) {
        await signOutFirebaseUser();
        redirectToLogin();
    } else if (!user || user.isAnonymous) {
        redirectToLogin();
    } else if (
        user.providerData.some(provider => provider.providerId === 'password') &&
        !user.emailVerified
    ) {
        const prefix = currentUrl.pathname.includes('/studios/') ? '../' : './';
        const loginUrl = new URL(`${prefix}login.html`, window.location.href);
        loginUrl.searchParams.set('emailUnverified', '1');
        loginUrl.searchParams.set(
            'returnTo',
            `${currentUrl.pathname}${currentUrl.search}${currentUrl.hash}`
        );
        window.location.replace(loginUrl.href);
    } else {
        const sessionExpiresAt = localSession.getSessionExpiresAt();
        if (sessionExpiresAt !== null) scheduleSessionExpiry(sessionExpiresAt);
        const profile = await fetchAccountProfile();
        if (!isProfilePage && !profile?.username) {
            redirectToProfile();
        } else {
            if (profile?.username) {
                window.HenchiesPlayerProfile = { uid: user.uid, username: profile.username };
                document.querySelectorAll('[data-session-username]').forEach(element => {
                    element.textContent = profile.username;
                });
            }
            document.documentElement.style.visibility = 'visible';
        }
    }
} catch (error) {
    console.error('[AUTH] Could not verify signed-in account:', error);
    const main = document.createElement('main');
    main.className = 'mx-auto mt-12 max-w-xl rounded-lg border border-red-700 bg-red-950 p-6 text-sm text-red-100 shadow-xl';
    const heading = document.createElement('h1');
    heading.className = 'mb-2 text-lg font-bold';
    heading.textContent = 'Account check failed';
    const message = document.createElement('p');
    message.textContent = 'Could not verify your account. Check your connection, then reload or sign in again.';
    const loginLink = document.createElement('a');
    loginLink.className = 'mt-4 inline-block font-bold text-amber-300 underline';
    loginLink.href = new URL(
        currentUrl.pathname.includes('/studios/') ? '../login.html' : './login.html',
        window.location.href
    ).href;
    loginLink.textContent = 'Return to sign in';
    main.append(heading, message, loginLink);
    document.body.replaceChildren(main);
    document.documentElement.style.visibility = 'visible';
}
