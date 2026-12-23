import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatDialog } from '@angular/material/dialog';
import { MatDividerModule } from '@angular/material/divider';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { track } from '../../../services/analytics';
import { AuthService } from '../../../services/auth.service';
import { PlannerStore } from '../../../services/planner-store.service';
import { buildBackupJson, buildIcs, downloadFile, parseBackupJson } from '../../../services/export';
import { OpenPlannerDialog } from '../dialogs/open-planner-dialog';
import { ConfirmDialog, ConfirmData } from '../dialogs/confirm-dialog';

/** Title bar: save status, Google sign-in, and the menu of planner actions. */
@Component({
  selector: 'app-planner-header',
  imports: [MatButtonModule, MatDividerModule, MatMenuModule, MatTooltipModule],
  templateUrl: './planner-header.html',
  styleUrl: './planner-header.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PlannerHeader {
  protected readonly store = inject(PlannerStore);
  protected readonly auth = inject(AuthService);
  private readonly dialog = inject(MatDialog);

  protected readonly syncLabel = computed(() => {
    if (!this.store.canEdit()) return '';
    switch (this.store.sync()) {
      case 'saving':
        return 'Saving...';
      case 'offline':
        return 'Offline: changes will sync later';
      case 'error':
        return 'Not saved';
      default:
        return 'All changes saved';
    }
  });

  protected async signIn(): Promise<void> {
    try {
      await this.auth.signInWithGoogle();
      track('planner-sign-in');
    } catch {
      this.store.say('Google sign-in failed. Please try again.');
    }
  }

  protected async signOut(): Promise<void> {
    const ok = await this.confirm({
      title: 'Sign out?',
      message:
        'Your planner stays saved to your Google account. You will need to sign in again to open it on this device.',
      confirm: 'Sign out',
    });
    if (ok) await this.auth.signOut();
  }

  protected async startSharing(): Promise<void> {
    const ok = await this.confirm({
      title: 'Share a view-only link?',
      message:
        'Anyone with the link can see your leave, but only you can change it. You can stop sharing at any time.',
      confirm: 'Share',
    });
    if (!ok || !(await this.store.setShared(true))) return;
    track('planner-share-link');
    this.copyLink();
  }

  protected async stopSharing(): Promise<void> {
    if (!(await this.store.setShared(false))) return;
    track('planner-share-stop');
    this.store.say('Sharing stopped. Only you can open this planner now.');
  }

  protected copyLink(): void {
    navigator.clipboard
      .writeText(this.store.shareLink())
      .then(() => this.store.say('View-only link copied'))
      .catch(() => this.store.say('Sharing is on. Copy the link from the address bar.'));
  }

  protected openOther(): void {
    this.dialog
      .open<OpenPlannerDialog, void, string>(OpenPlannerDialog, { width: '420px' })
      .afterClosed()
      .subscribe((text) => {
        if (text && this.store.openFromInput(text)) {
          track('planner-open-other');
          this.store.say('Opening planner...');
        }
      });
  }

  protected async startNew(): Promise<void> {
    const ok = await this.confirm({
      title: 'Start a new planner?',
      message:
        'Your account will open the new, empty planner from now on. Your current one is not deleted, but you will need its link to go back to it: copy it from the address bar first.',
      confirm: 'Start new',
    });
    const uid = this.auth.user()?.uid;
    if (ok && uid && this.auth.isGoogle()) {
      track('planner-new');
      await this.store.createPlanner(uid, true);
    }
  }

  protected exportCalendar(): void {
    const year = this.store.year();
    track('planner-export-calendar');
    downloadFile(`leave-${year}.ics`, buildIcs(this.store.leaves(), year), 'text/calendar');
  }

  protected downloadBackup(): void {
    const planner = this.store.planner();
    if (!planner) return;
    track('planner-backup-download');
    const date = new Date().toISOString().slice(0, 10);
    downloadFile(`leave-planner-backup-${date}.json`, buildBackupJson(planner), 'application/json');
  }

  protected async restoreFromFile(input: HTMLInputElement): Promise<void> {
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    const data = parseBackupJson(await file.text());
    if (!data) {
      this.store.say('That file is not a leave planner backup');
      return;
    }
    const ok = await this.confirm({
      title: 'Restore this backup?',
      message: `This replaces everything in the current planner with the ${Object.keys(data.leaves).length} days in the backup file.`,
      confirm: 'Restore',
    });
    if (ok) {
      this.store.replaceAll(data);
      track('planner-backup-restore');
      this.store.say('Backup restored');
    }
  }

  private confirm(data: ConfirmData): Promise<boolean> {
    return new Promise((resolve) =>
      this.dialog
        .open<ConfirmDialog, ConfirmData, boolean>(ConfirmDialog, { data, width: '420px' })
        .afterClosed()
        .subscribe((result) => resolve(result === true)),
    );
  }
}
