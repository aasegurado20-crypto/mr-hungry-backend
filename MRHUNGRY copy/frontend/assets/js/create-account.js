function togglePasswordVisibility(inputId, btn) {
    const input = document.getElementById(inputId);
    const icon = btn.querySelector('i');
    if (input.type === 'password') {
        input.type = 'text';
        icon.className = 'fa-regular fa-eye text-xs text-amber-400';
    } else {
        input.type = 'password';
        icon.className = 'fa-regular fa-eye-slash text-xs text-stone-400';
    }
}

function handleSignUp(event) {
    event.preventDefault();
    const email = document.getElementById('signup-email').value.trim();
    const username = document.getElementById('signup-username').value.trim();
    const pass = document.getElementById('signup-password').value;
    const confirmPass = document.getElementById('signup-confirm-password').value;

    if (pass !== confirmPass) {
        alert('Passwords do not match.');
        return;
    }

    const currentUser = { username, email, registeredAt: new Date().toISOString() };
    localStorage.setItem('mrHungryUserSession', JSON.stringify(currentUser));
    window.location.href = 'homepage.html';
}