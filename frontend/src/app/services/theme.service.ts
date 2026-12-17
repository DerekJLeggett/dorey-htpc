import { Injectable, effect, signal } from '@angular/core';

export type Theme = 'light' | 'dark';

@Injectable({
	providedIn: 'root'
})
export class ThemeService {
	private readonly STORAGE_KEY = 'app-theme';
	private readonly DEFAULT_THEME: Theme = 'light';

	theme = signal<Theme>(this.getInitialTheme());

	constructor() {
		// Effect to persist theme changes to localStorage and update DOM
		effect(() => {
			const currentTheme = this.theme();
			localStorage.setItem(this.STORAGE_KEY, currentTheme);
			this.applyTheme(currentTheme);
		});
	}

	toggleTheme(): void {
		this.theme.update(current => current === 'light' ? 'dark' : 'light');
	}

	setTheme(theme: Theme): void {
		this.theme.set(theme);
	}

	private getInitialTheme(): Theme {
		// Try to get theme from localStorage
		const stored = localStorage.getItem(this.STORAGE_KEY) as Theme | null;
		if (stored === 'light' || stored === 'dark') {
			return stored;
		}

		// Check system preference
		if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
			return 'dark';
		}

		return this.DEFAULT_THEME;
	}

	private applyTheme(theme: Theme): void {
		const root = document.documentElement;
		root.setAttribute('data-theme', theme);
	}
}
