export class MainNav extends HTMLElement {
    connectedCallback() {
        const activePage = this.getAttribute('active-page') || 'game';
        const subtitle = this.getAttribute('subtitle') || 'Match Setup Lobby';

        // Dynamically resolve relative paths based on directory depth
        const isStudio = window.location.pathname.includes('/studios/');
        const prefix = isStudio ? '../' : './';

        const links = [
            { id: 'game', href: prefix + 'game.html', text: 'Game Table' },
            { id: 'deckbuilder', href: prefix + 'deckbuilder.html', text: 'Deckbuilder' },
            { id: 'creator_studio', href: isStudio ? 'creator.html' : 'studios/creator.html', text: 'Creator Studio' },
            { id: 'tribe_studio', href: isStudio ? 'tribes.html' : 'studios/tribes.html', text: 'Tribe Studio' },
            { id: 'statistics', href: prefix + 'statistics.html', text: 'Statistics' }
        ];

        const navLinksHtml = links.map(link => {
            const isActive = link.id === activePage;
            const classes = isActive
                ? 'text-amber-400 border-b-2 border-amber-400 pb-0.5'
                : 'text-slate-400 hover:text-slate-200 transition-colors block py-2 md:py-0';
            const ariaCurrent = isActive ? ' aria-current="page"' : '';
            return `<a href="${link.href}" class="${classes}"${ariaCurrent}>${link.text}</a>`;
        }).join('');
        const profileLinkClass = activePage === 'profile'
            ? 'text-amber-400'
            : 'text-slate-300 hover:text-amber-300';
        const profileAriaCurrent = activePage === 'profile' ? ' aria-current="page"' : '';

        this.innerHTML = `
            <header id="main-nav-header" class="relative z-[100] glass-panel border-b border-slate-800 px-4 py-2 sm:py-3 flex flex-wrap justify-between items-center shadow-md">
                <div class="flex items-center justify-between w-full md:w-auto">
                    <div class="flex items-center gap-3">
                        <span class="text-lg sm:text-xl font-black bg-gradient-to-r from-amber-400 via-yellow-500 to-amber-600 bg-clip-text text-transparent">
                            HENCHIES 2
                        </span>
                        <span class="text-[10px] sm:text-xs px-2 py-0.5 rounded-full bg-slate-800 border border-slate-700 text-amber-300 font-semibold truncate max-w-[120px] sm:max-w-none" id="header-room-badge">
                            ${subtitle}
                        </span>
                    </div>
                    
                    <button id="mobile-menu-toggle" type="button" aria-label="Open site menu" aria-controls="mobile-nav-menu" aria-expanded="false" class="md:hidden text-amber-400 hover:text-amber-300 focus:outline-none p-1">
                        <svg class="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"></path></svg>
                    </button>
                </div>
                
                <!-- Nav Links -->
                <nav id="mobile-nav-menu" class="hidden md:flex flex-col md:flex-row w-full md:w-auto items-start md:items-center gap-2 md:gap-4 text-xs font-bold uppercase tracking-wider mt-3 md:mt-0 border-t border-slate-800 md:border-none pt-2 md:pt-0">
                    ${navLinksHtml}
                    <div class="md:hidden flex w-full flex-col gap-2 border-t border-slate-800 pt-3">
                        <span class="text-slate-400 normal-case tracking-normal">Signed in as <span data-session-username class="text-amber-300"></span></span>
                        <a href="${prefix}profile.html" class="${profileLinkClass}"${profileAriaCurrent}>Profile</a>
                        <button type="button" data-session-logout class="self-start rounded border border-slate-700 px-2 py-1 text-slate-300 hover:border-red-500 hover:text-red-300">Log out</button>
                    </div>
                </nav>
                <div id="account-menu-container" class="relative hidden md:block">
                    <button id="account-menu-toggle" type="button" aria-label="Open account menu" aria-haspopup="true" aria-controls="account-menu" aria-expanded="false"
                        class="rounded-lg border border-slate-700 p-2 text-amber-400 hover:border-amber-500 hover:text-amber-300 focus:outline-none focus:ring-2 focus:ring-amber-400">
                        <svg class="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M4 6h16M4 12h16M4 18h16"></path></svg>
                    </button>
                    <div id="account-menu" class="absolute right-0 z-[120] mt-2 hidden w-52 rounded-xl border border-slate-700 bg-slate-900 p-2 shadow-2xl">
                        <div class="border-b border-slate-700 px-3 py-2 text-xs">
                            <span class="text-slate-400">Signed in as</span>
                            <span data-session-username class="mt-1 block break-all font-bold text-amber-300"></span>
                        </div>
                        <a href="${prefix}profile.html" class="block rounded-lg px-3 py-2 text-sm ${profileLinkClass} hover:bg-slate-800"${profileAriaCurrent}>Profile</a>
                        <button type="button" data-session-logout class="block w-full rounded-lg px-3 py-2 text-left text-sm text-slate-200 hover:bg-slate-800 hover:text-red-300">Log out</button>
                    </div>
                </div>
            </header>
        `;

        const username = window.HenchiesPlayerProfile?.username || '';
        this.querySelectorAll('[data-session-username]').forEach(sessionUsername => {
            sessionUsername.textContent = username;
        });

        this.querySelectorAll('[data-session-logout]').forEach(button => button.addEventListener('click', async () => {
            button.disabled = true;
            try {
                await window.HenchiesLocalSession?.signOut();
            } catch (error) {
                console.error('Could not sign out:', error);
                button.disabled = false;
                window.dispatchEvent(new CustomEvent('henchies_toast', {
                    detail: { msg: 'Could not sign out. Please try again.', type: 'error' }
                }));
            }
        }));

        const toggleBtn = this.querySelector('#mobile-menu-toggle');
        if (toggleBtn) {
            toggleBtn.addEventListener('click', () => {
                const menu = this.querySelector('#mobile-nav-menu');
                const isExpanded = toggleBtn.getAttribute('aria-expanded') === 'true';
                toggleBtn.setAttribute('aria-expanded', String(!isExpanded));
                toggleBtn.setAttribute('aria-label', isExpanded ? 'Open site menu' : 'Close site menu');
                menu.classList.toggle('hidden', isExpanded);
                menu.classList.toggle('flex', !isExpanded);
            });
        }

        const accountToggle = this.querySelector('#account-menu-toggle');
        const accountMenu = this.querySelector('#account-menu');
        const closeAccountMenu = () => {
            accountMenu.classList.add('hidden');
            accountToggle.setAttribute('aria-expanded', 'false');
        };
        accountToggle.addEventListener('click', () => {
            const isExpanded = accountToggle.getAttribute('aria-expanded') === 'true';
            accountToggle.setAttribute('aria-expanded', String(!isExpanded));
            accountMenu.classList.toggle('hidden', isExpanded);
        });
        document.addEventListener('click', event => {
            if (!this.querySelector('#account-menu-container').contains(event.target)) {
                closeAccountMenu();
            }
        });
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && accountToggle.getAttribute('aria-expanded') === 'true') {
                closeAccountMenu();
                accountToggle.focus();
            }
        });
    }
}
customElements.define('main-nav', MainNav);