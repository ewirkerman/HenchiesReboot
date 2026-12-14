const form = document.getElementById('registration-form');
const emailInput = document.getElementById('registration-email');
const passwordInput = document.getElementById('registration-password');
const confirmPasswordInput = document.getElementById('registration-password-confirm');
const submitButton = document.getElementById('register-submit');
const errorMessage = document.getElementById('registration-error');
const statusMessage = document.getElementById('registration-status');
const signInLink = document.getElementById('sign-in-link');

const returnPath = window.HenchiesLocalSession.getReturnPath();
if (returnPath) {
    const signInUrl = new URL(signInLink.href, window.location.href);
    signInUrl.searchParams.set('returnTo', returnPath);
    signInLink.href = signInUrl.href;
}

function setError(message) {
    errorMessage.textContent = message;
    statusMessage.textContent = '';
}

function setStatus(message) {
    errorMessage.textContent = '';
    statusMessage.textContent = message;
}

function getRegistrationErrorMessage(error) {
    switch (error.code) {
        case 'auth/email-already-in-use':
            return 'An account already uses this email. Sign in or reset its password.';
        case 'auth/invalid-email':
            return 'Enter a valid email address.';
        case 'auth/weak-password':
            return 'Choose a stronger password.';
        case 'auth/operation-not-allowed':
            return 'Email and password sign-in is not enabled for this Firebase project.';
        case 'auth/unauthorized-domain':
            return 'This site is not authorized in Firebase Authentication settings.';
        case 'auth/network-request-failed':
            return 'Could not reach the sign-in service. Check your connection.';
        default:
            return 'Account creation failed. Please try again.';
    }
}

confirmPasswordInput.addEventListener('input', () => {
    confirmPasswordInput.setCustomValidity(
        confirmPasswordInput.value === passwordInput.value ? '' : 'Passwords do not match.'
    );
});
passwordInput.addEventListener('input', () => {
    confirmPasswordInput.dispatchEvent(new Event('input'));
});

form.addEventListener('submit', async event => {
    event.preventDefault();
    setError('');
    if (passwordInput.value !== confirmPasswordInput.value) {
        confirmPasswordInput.setCustomValidity('Passwords do not match.');
    } else {
        confirmPasswordInput.setCustomValidity('');
    }
    if (!form.reportValidity()) return;

    submitButton.disabled = true;
    let firebase;
    let accountCreated = false;
    try {
        firebase = await import('./firebase.js');
        const credential = await firebase.createEmailPasswordAccount(
            emailInput.value,
            passwordInput.value,
            false
        );
        accountCreated = true;
        await firebase.sendAccountVerificationEmail(credential.user);
    } catch (error) {
        console.error('Email account creation or verification failed:', error);
        if (firebase && accountCreated) {
            try {
                await firebase.signOutFirebaseUser();
            } catch (signOutError) {
                console.error('Could not sign out after registration:', signOutError);
            }
            window.HenchiesLocalSession.clearSession();
            setError('Your account was created, but we could not send a verification email. Sign in to retry.');
        } else {
            setError(getRegistrationErrorMessage(error));
        }
        submitButton.disabled = false;
        return;
    }

    try {
        await firebase.signOutFirebaseUser();
        window.HenchiesLocalSession.clearSession();
        form.hidden = true;
        setStatus('Account created. Verify your email using the link we sent, then sign in.');
    } catch (error) {
        console.error('Could not end registration session:', error);
        setError('Your verification email was sent, but we could not end the registration session. Please return to sign in.');
    } finally {
        submitButton.disabled = false;
    }
});
