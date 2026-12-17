import { Component, inject, signal, ChangeDetectionStrategy } from '@angular/core';
import { CommonModule } from '@angular/common';
import { LocaleService } from '../../services/locale.service';

@Component({
  selector: 'app-locale-selector',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './locale-selector.component.html',
  styleUrls: ['./locale-selector.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LocaleSelectorComponent {
  locale = inject(LocaleService);
  showDropdown = signal(false);

  toggleDropdown(): void {
    this.showDropdown.update(v => !v);
  }

  closeDropdown(): void {
    this.showDropdown.set(false);
  }

  /** Escape closes the dropdown (standard menu behavior for TV remotes too). */
  onDropdownKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.stopPropagation();
      this.closeDropdown();
    }
  }

  selectCountry(countryCode: string): void {
    this.locale.setCountry(countryCode);
    this.closeDropdown();
  }

  /** Switch language within the current country without closing the menu. */
  selectLanguage(languageCode: string): void {
    this.locale.selectLanguage(languageCode);
  }
}
