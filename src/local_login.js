const form = document.getElementById('local-login-form');
const emailInput = document.getElementById('local-email');
const passwordInput = document.getElementById('local-password');
const rememberInput = document.getElementById('remember-me');
const errorMessage = document.getElementById('login-error');
const statusMessage = document.getElementById('google-login-status');
const googleClientId = document.querySelector('meta[name="google-signin-client_id"]')?.content.trim();
const createAccountLink = document.getElementById('create-account');

const returnPath = window.HenchiesLocalSession.getReturnPath();
if (returnPath) {
    const registrationUrl = new URL(createAccountLink.href, window.location.href);
    registrationUrl.searchParams.set('returnTo', returnPath);
    createAccountLink.href = registrationUrl.href;
}

function setError(message) {
    errorMessage.textContent = message;
    statusMessage.textContent = '';
}

function setStatus(message) {
    errorMessage.textContent = '';
    statusMessage.textContent = message;
}

function getAuthErrorMessage(error) {
    switch (error.code) {
        case 'auth/email-already-in-use':
            return 'An account already uses this email. Sign in or reset its password.';
        case 'auth/invalid-email':
            return 'Enter a valid email address.';
        case 'auth/weak-password':
            return 'Choose a stronger password.';
        case 'auth/invalid-credential':
        case 'auth/invalid-login-credentials':
        case 'auth/user-not-found':
        case 'auth/wrong-password':
            return 'Email or password is incorrect.';
        case 'auth/too-many-requests':
            return 'Too many attempts. Wait a while, then try again.';
        case 'auth/network-request-failed':
            return 'Could not reach the sign-in service. Check your connection.';
        case 'auth/operation-not-allowed':
            return 'Email and password sign-in is not enabled for this Firebase project.';
        case 'auth/unauthorized-domain':
            return 'This site is not authorized in Firebase Authentication settings.';
        default:
            return 'Authentication failed. Please try again.';
    }
}

async function loadGoogleIdentityServices() {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.async = true;
        script.onload = resolve;
        script.onerror = () => reject(new Error('Google sign-in could not be loaded.'));
        document.head.appendChild(script);
    });
}

async function finishSignIn(user, firebase) {
    if (user.providerData.some(provider => provider.providerId === 'password') && !user.emailVerified) {
        try {
            await firebase.sendAccountVerificationEmail(user);
            setStatus('Verify your email using the link we just sent, then sign in again.');
        } catch (error) {
            console.error('Could not send email verification:', error);
            setError('Your email is not verified, and we could not send a verification link. Try again later.');
        } finally {
            await firebase.signOutFirebaseUser();
        }
        return;
    }

    const profile = await firebase.fetchAccountProfile();
    const returnPath = window.HenchiesLocalSession.getReturnPath();
    if (profile?.username) {
        window.HenchiesLocalSession.setSession(profile.username, rememberInput.checked);
        window.location.replace(returnPath || window.HenchiesLocalSession.defaultAppPath());
        return;
    }

    const initialUsername = user.displayName || user.email?.split('@')[0] || 'Player';
    window.HenchiesLocalSession.setSession(initialUsername, rememberInput.checked);
    const profileUrl = new URL('profile.html', window.location.href);
    if (returnPath) profileUrl.searchParams.set('returnTo', returnPath);
    profileUrl.searchParams.set('rememberMe', String(rememberInput.checked));
    window.location.replace(profileUrl.href);
}

async function handleGoogleCredential(response) {
    if (!response.credential) {
        setError('Google did not return a sign-in credential. Please try again.');
        return;
    }

    try {
        const firebase = await import('./firebase.js');
        await firebase.setFirebaseAuthPersistence(rememberInput.checked);
        const credential = await firebase.signInWithGoogleIdToken(response.credential);
        await finishSignIn(credential.user, firebase);
    } catch (error) {
        console.error('Google sign-in failed:', error);
        if (error.code === 'profile/storage-unavailable' || error.code === 'permission-denied') {
            setError('Google sign-in succeeded, but your profile could not be loaded. Please try again.');
        } else {
            setError(getAuthErrorMessage(error));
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
        setError('Google sign-in is temporarily unavailable. You can use email and password.');
    }
}

form.addEventListener('submit', async event => {
    event.preventDefault();
    setError('');

    try {
        const firebase = await import('./firebase.js');
        const credential = await firebase.signInWithEmailPassword(
            emailInput.value,
            passwordInput.value,
            rememberInput.checked
        );
        await finishSignIn(credential.user, firebase);
    } catch (error) {
        console.error('Email sign-in failed:', error);
        setError(getAuthErrorMessage(error));
    }
});

document.getElementById('password-reset').addEventListener('click', async () => {
    setError('');
    if (!emailInput.value.trim()) {
        setError('Enter your email address first so we know where to send the reset link.');
        emailInput.focus();
        return;
    }

    try {
        const { sendAccountPasswordReset } = await import('./firebase.js');
        await sendAccountPasswordReset(emailInput.value);
        setStatus('If an account exists for that email, a password-reset link has been sent.');
    } catch (error) {
        console.error('Password reset request failed:', error);
        if (error.code === 'auth/invalid-email') {
            setError('Enter a valid email address.');
        } else if (error.code === 'auth/too-many-requests') {
            setError('Too many requests. Wait a while, then try again.');
        } else {
            setError('Could not send the reset email. Check your connection and try again.');
        }
    }
});

if (new URLSearchParams(window.location.search).get('emailUnverified') === '1') {
    setStatus('Verify your email before signing in. Use the link in your inbox, then try again.');
}

offerGoogleSignIn();
