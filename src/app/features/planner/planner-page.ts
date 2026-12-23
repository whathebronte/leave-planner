import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  untracked,
} from '@angular/core';
import { MatButtonModule } from '@angular/material/button';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatDialog } from '@angular/material/dialog';
import { MatSnackBar } from '@angular/material/snack-bar';
import { AVAILABLE_YEARS } from '../../data/holidays';
import { AuthService } from '../../services/auth.service';
import { buildYear } from '../../services/calendar';
import { LocalBackupService } from '../../services/local-backup.service';
import { PlannerStore } from '../../services/planner-store.service';
import { BalanceCard } from './balance-card/balance-card';
import { BreakSummary } from './break-summary/break-summary';
import { Legend } from './legend/legend';
import { ConfirmData, ConfirmDialog } from './dialogs/confirm-dialog';
import { ModeBar } from './mode-bar/mode-bar';
import { MonthCalendar } from './month-calendar/month-calendar';
import { PlannerHeader } from './planner-header/planner-header';
import { track } from '../../services/analytics';

/** The whole planner screen, including the loading, offline, not found and error states. */
@Component({
  selector: 'app-planner-page',
  imports: [
    BalanceCard,
    BreakSummary,
    Legend,
    MatButtonModule,
    MatButtonToggleModule,
    MatProgressSpinnerModule,
    ModeBar,
    MonthCalendar,
    PlannerHeader,
  ],
  templateUrl: './planner-page.html',
  styleUrl: './planner-page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PlannerPage {
  protected readonly store = inject(PlannerStore);
  protected readonly auth = inject(AuthService);
  private readonly backup = inject(LocalBackupService);
  private readonly snackBar = inject(MatSnackBar);
  private readonly dialog = inject(MatDialog);

  protected readonly years = AVAILABLE_YEARS;
  protected readonly months = computed(() => buildYear(this.store.year()));

  /**
   * If the planner on the server is empty but this device has a backup with bookings,
   * offer to put them back. This is the safety net for the "everything disappeared" problem.
   */
  protected readonly recoverable = computed(() => {
    const planner = this.store.planner();
    if (!this.store.canEdit() || !planner || Object.keys(planner.leaves).length > 0) return null;
    const saved = this.backup.get(planner.id);
    return saved && Object.keys(saved.planner.leaves).length > 0 ? saved : null;
  });

  constructor() {
    effect(() => {
      const notice = this.store.notice();
      if (notice)
        this.snackBar.open(notice.text, undefined, { duration: 3000, verticalPosition: 'top' });
    });
    effect(() => {
      const plannerId = this.store.claimQuestion();
      if (plannerId) untracked(() => this.askIfMine(plannerId));
    });
  }

  /** Closing the box without choosing counts as "no", so nobody is locked out by accident. */
  protected askIfMine(plannerId: string): void {
    this.dialog
      .open<ConfirmDialog, ConfirmData, boolean>(ConfirmDialog, {
        width: '420px',
        data: {
          title: 'Is this your planner?',
          message:
            'Say yes only if you made it. It will be saved to your Google account, and only you will be able to open and edit it. This cannot be undone. If someone sent you this link, choose no.',
          confirm: 'Yes, it is mine',
          cancel: 'No',
        },
      })
      .afterClosed()
      .subscribe((isMine) => void this.store.answerClaim(plannerId, isMine === true));
  }

  protected restoreLocal(): void {
    const saved = this.recoverable();
    if (!saved) return;
    this.store.replaceAll({ leaves: saved.planner.leaves, totals: saved.planner.totals });
    track('planner-backup-restore');
    this.store.say('Restored from this device');
  }

  protected dismissLocal(): void {
    const id = this.store.plannerId();
    if (id) this.backup.clear(id);
    this.store.say('Backup on this device removed');
  }

  protected openMine(): void {
    void this.store.openMine();
  }

  protected signIn(): void {
    this.auth
      .signInWithGoogle()
      .then(() => track('planner-sign-in'))
      .catch(() => this.store.say('Google sign-in failed. Please try again.'));
  }

  protected reload(): void {
    window.location.reload();
  }

  protected formatDate(iso: string): string {
    return new Date(iso).toLocaleDateString(undefined, {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  }

  protected countDays(leaves: Record<string, number>): number {
    return Object.values(leaves).filter((v) => v > 0).length;
  }
}
