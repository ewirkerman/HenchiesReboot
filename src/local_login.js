const form = document.getElementById('local-login-form');
const usernameInput = document.getElementById('local-username');
const passwordInput = document.getElementById('local-password');
const rememberInput = document.getElementById('remember-me');
const errorMessage = document.getElementById('login-error');
const googleLoginStatus = document.getElementById('google-login-status');
const googleClientId = document.querySelector('meta[name="google-signin-client_id"]')?.content.trim();

function loadGoogleIdentityServices() {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.onload = resolve;
        script.onerror = () => reject(new Error('Google sign-in could not be loaded.'));
        document.head.appendChild(script);
    });
}

function showGoogleError(message) {
    googleLoginStatus.textContent = message;
}

async function handleGoogleCredential(response) {
    if (!response.credential) {
        showGoogleError('Google did not return a sign-in credential. Please try again.');
        return;
    }

    try {
        const { fetchAccountProfile, signInWithGoogleIdToken } = await import('./firebase.js');
        const credential = await signInWithGoogleIdToken(response.credential);
        const profile = await fetchAccountProfile();
        const returnPath = window.HenchiesLocalSession.getReturnPath();
        if (!profile?.username) {
            const initialUsername = credential.user.displayName || credential.user.email;
            if (!initialUsername) {
                throw new Error('Google account has no display name or email.');
            }
            window.HenchiesLocalSession.setSession(initialUsername, rememberInput.checked);
            const profileUrl = new URL('profile.html', window.location.href);
            if (returnPath) profileUrl.searchParams.set('returnTo', returnPath);
            profileUrl.searchParams.set('rememberMe', String(rememberInput.checked));
            window.location.replace(profileUrl.href);
            return;
        }

        window.HenchiesLocalSession.setSession(profile.username, rememberInput.checked);
        window.location.replace(
            returnPath ||
            window.HenchiesLocalSession.defaultAppPath()
        );
    } catch (error) {
        console.error('Google sign-in failed:', error);
        if (error.code === 'auth/unauthorized-domain') {
            showGoogleError('This site is not authorized for Google sign-in. Add its domain in Firebase Authentication settings.');
        } else if (error.code === 'auth/operation-not-allowed') {
            showGoogleError('Google sign-in is not enabled for this Firebase project.');
        } else if (error.code === 'profile/storage-unavailable' || error.code === 'permission-denied') {
            showGoogleError('Google sign-in succeeded, but your profile could not be loaded. Please try again.');
        } else {
            showGoogleError('Google sign-in failed. Please try again or use username and password.');
        }
    }
}

async function offerGoogleSignIn() {
    if (!googleClientId) {
        console.error('Google sign-in is unavailable: the Google OAuth Web client ID is missing.');
        return;
    }

    try {
        await loadGoogleIdentityServices();
        window.google.accounts.id.initialize({
            client_id: googleClientId,
            callback: handleGoogleCredential,
            auto_select: false
        });
        window.google.accounts.id.prompt();
    } catch (error) {
        console.error('Google One Tap could not be initialized:', error);
        showGoogleError('Google sign-in is temporarily unavailable. Please use username and password.');
    }
}

form.addEventListener('submit', event => {
    event.preventDefault();
    errorMessage.textContent = '';

    const username = usernameInput.value.trim();
    const password = passwordInput.value;

    if (!username || !password) {
        errorMessage.textContent = 'Enter a username and password to continue.';
        return;
    }

    window.HenchiesLocalSession.setSession(username, rememberInput.checked);

    if (!window.HenchiesLocalSession.getUser()) {
        errorMessage.textContent = 'Could not create a browser session. Check your cookie settings.';
        return;
    }

    window.location.replace(
        window.HenchiesLocalSession.getReturnPath() ||
        window.HenchiesLocalSession.defaultAppPath()
    );
});

offerGoogleSignIn();
