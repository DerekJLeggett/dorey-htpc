import { Component, ChangeDetectionStrategy, inject, signal } from '@angular/core';
import { CommonModule } from '@angular/common';

import {
  ProfileService,
  PROFILE_ICONS,
  profileIcon,
  ProfileInfo,
} from '../../services/profile.service';

/**
 * Nav chip + panel for user profiles: switch, create (name + built-in icon
 * grid), edit, delete. Profile-backed favorites/subscriptions reload
 * themselves when the active profile changes.
 */
@Component({
  selector: 'app-profile-picker',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './profile-picker.component.html',
  styleUrls: ['./profile-picker.component.css'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProfilePickerComponent {
  readonly profiles = inject(ProfileService);
  readonly icons = PROFILE_ICONS;
  readonly iconFor = profileIcon;

  readonly open = signal(false);
  readonly formOpen = signal(false);
  readonly editName = signal('');
  readonly editIcon = signal('person');
  readonly editingId = signal<number | null>(null);
  readonly error = signal<string | null>(null);

  toggle(): void {
    this.open.update((v) => !v);
    if (!this.open()) { this.resetForm(); }
  }

  startCreate(): void {
    this.editingId.set(null);
    this.editName.set('');
    this.editIcon.set('person');
    this.formOpen.set(true);
    this.error.set(null);
  }

  startEdit(p: ProfileInfo): void {
    this.editingId.set(p.id);
    this.editName.set(p.name);
    this.editIcon.set(p.icon);
    this.formOpen.set(true);
    this.error.set(null);
  }

  resetForm(): void {
    this.formOpen.set(false);
    this.editingId.set(null);
    this.error.set(null);
  }

  pickIcon(key: string): void {
    this.editIcon.set(key);
  }

  async save(): Promise<void> {
    const name = this.editName().trim();
    if (!name) {
      this.error.set('Pick a name');
      return;
    }
    const editing = this.editingId();
    const ok =
      editing !== null
        ? await this.profiles.updateProfile(editing, name, this.editIcon())
        : (await this.profiles.createProfile(name, this.editIcon())) !== null;
    if (!ok) {
      this.error.set('Could not save — that name may already be in use');
      return;
    }
    this.resetForm();
  }

  /** Only non-default profiles can be removed (the store enforces this too). */
  async remove(p: ProfileInfo): Promise<void> {
    if (p.id === ProfileService.DEFAULT_ID) { return; }
    const ok = await this.profiles.deleteProfile(p.id);
    if (!ok) { this.error.set('Could not delete this profile'); }
  }

  choose(p: ProfileInfo): void {
    this.profiles.setActiveProfile(p.id);
    this.open.set(false);
    this.resetForm();
  }
}
