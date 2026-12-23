import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import {
  DocumentReference,
  FieldPath,
  Unsubscribe,
  collection,
  deleteField,
  doc,
  getDocFromServer,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { AVAILABLE_YEARS } from '../data/holidays';
import {
  DEFAULT_ALLOWANCE,
  DateKey,
  DayValue,
  Mode,
  PLANNERS,
  Planner,
  USERS,
  plannerFromFirestore,
} from '../models/planner.model';
import { AuthService } from './auth.service';
import { costOfChange, leaveUsed, nextValue } from './calendar';
import { LocalBackupService } from './local-backup.service';
import { FIRESTORE } from './firebase';
import { trackOnce } from './analytics';

/**
 * What the screen should show.
 *  loading   : still connecting
 *  waiting   : offline and this device has no copy yet (we wait, we never save a blank planner)
 *  signed-out: nothing to open yet, so invite them to sign in with Google
 *  ready     : planner is open (see `access` for whether it can be edited)
 *  not-found : the link points to a planner that does not exist
 *  private   : the planner belongs to another account, and its owner is not sharing it
 *  error     : something else went wrong (message in `errorMessage`)
 */
export type LoadStatus =
  'loading' | 'waiting' | 'signed-out' | 'ready' | 'not-found' | 'private' | 'error';

/**
 * What the person looking at the open planner may do.
 *  owner     : it is saved to their Google account, so they can edit and share it
 *  viewer    : someone shared it with them, so they can only look
 *  unclaimed : an older planner nobody has saved to an account yet, so it is view-only
 *              until someone signs in and says it is theirs
 */
export type Access = 'owner' | 'viewer' | 'unclaimed';
export type SyncStatus = 'saved' | 'saving' | 'offline' | 'error';

interface UndoStep {
  key: DateKey;
  previous: DayValue | null;
}

/** What to do with the open planner right after someone signs in with Google. */
export type SignInStep = 'open-saved' | 'create' | 'already-mine' | 'ask' | 'stay';

const SHARE_WAIT_MS = 10_000;
const URL_PARAM = 'uid'; // kept from the old app so existing links keep working

/**
 * The single place that reads and writes the planner.
 *
 * How this prevents the "my data disappeared" bug:
 *  1. It never creates or overwrites a whole planner when loading. The old app
 *     saved a blank planner whenever it could not see yours (for example on a
 *     weak connection), which wiped it.
 *  2. Each tap only changes that one day, so two devices or an old open tab
 *     cannot overwrite each other's changes.
 *  3. A copy of the last synced planner is kept on the device (LocalBackupService).
 */
@Injectable({ providedIn: 'root' })
export class PlannerStore {
  private readonly db = inject(FIRESTORE);
  private readonly auth = inject(AuthService);
  private readonly backup = inject(LocalBackupService);

  private unsubscribe: Unsubscribe | null = null;
  private readonly undoStack = signal<UndoStep[]>([]);

  readonly status = signal<LoadStatus>('loading');
  readonly sync = signal<SyncStatus>('saved');
  readonly errorMessage = signal<string>('');
  readonly planner = signal<Planner | null>(null);
  readonly plannerId = signal<string | null>(null);
  /** Short messages for the pop-up toast. */
  readonly notice = signal<{ text: string; at: number } | null>(null);
  /**
   * Set to a planner ID when the screen should ask "is this planner yours?".
   * The answer comes back through answerClaim().
   */
  readonly claimQuestion = signal<string | null>(null);

  readonly mode = signal<Mode>('leave');
  readonly year = signal<number>(defaultYear());

  readonly leaves = computed(() => this.planner()?.leaves ?? {});
  readonly allowance = computed(
    () => this.planner()?.totals[String(this.year())] ?? DEFAULT_ALLOWANCE,
  );
  readonly used = computed(() => leaveUsed(this.leaves(), this.year()));
  readonly remaining = computed(() => this.allowance() - this.used());
  readonly canUndo = computed(() => this.undoStack().length > 0);
  readonly access = computed<Access>(() =>
    accessFor(this.planner(), this.auth.isGoogle() ? (this.auth.user()?.uid ?? null) : null),
  );
  readonly canEdit = computed(() => this.status() === 'ready' && this.access() === 'owner');
  readonly shareLink = computed(() => {
    const id = this.plannerId();
    if (!id) return '';
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set(URL_PARAM, id);
    return url.toString();
  });

  constructor() {
    // Open a planner once we are signed in, and reconnect whenever the account changes
    // (permissions depend on who is signed in).
    let started = false;
    effect(() => {
      const uid = this.auth.user()?.uid;
      if (!uid) return;
      untracked(() => {
        if (!started) {
          started = true;
          void this.start();
        } else if (this.plannerId()) {
          this.open(this.plannerId()!);
        }
      });
    });

    // After a Google sign-in, tie the planner to that account.
    effect(() => {
      if (this.auth.googleSignIns() === 0) return;
      untracked(() => void this.linkToGoogleAccount());
    });
  }

  // ---------- Opening ----------

  private async start(): Promise<void> {
    const fromUrl = parsePlannerId(window.location.href);
    if (fromUrl) return this.open(fromUrl);

    const user = this.auth.user();
    const googleUid = this.auth.isGoogle() && user ? user.uid : null;
    let lookupFailed = false;
    if (googleUid) {
      try {
        const snap = await getDocFromServer(doc(this.db, USERS, googleUid));
        const id = snap.get('plannerId');
        if (typeof id === 'string') return this.open(id);
      } catch {
        // offline: fall through to the planner remembered on this device
        lookupFailed = true;
      }
    }

    const remembered = this.backup.lastPlannerId();
    if (remembered) return this.open(remembered);

    if (lookupFailed) {
      // They may well have a planner we could not look up, so never start a blank one here.
      this.errorMessage.set('Could not find your planner. Check your connection and reload.');
      this.status.set('error');
    } else if (googleUid) await this.createPlanner(googleUid);
    else this.status.set('signed-out');
  }

  /** Start listening to a planner. Any previous planner is disconnected first. */
  open(id: string): void {
    this.unsubscribe?.();
    if (id !== this.plannerId()) {
      this.planner.set(null);
      this.undoStack.set([]);
    }
    this.plannerId.set(id);
    this.status.set('loading');
    this.setUrl(id);

    this.unsubscribe = onSnapshot(
      this.ref(id),
      { includeMetadataChanges: true },
      (snap) => {
        if (!snap.exists()) {
          // "Not found" from the device's copy only means we have not reached the server yet.
          // Never save anything here: wait for the server's answer.
          this.status.set(snap.metadata.fromCache ? 'waiting' : 'not-found');
          return;
        }
        const planner = plannerFromFirestore(id, snap.data());
        const uid = this.auth.isGoogle() ? (this.auth.user()?.uid ?? null) : null;
        if (accessFor(planner, uid) === 'viewer' && !planner.shared) {
          // This device still holds a copy from before a sign-out. Keep it hidden.
          this.planner.set(null);
          this.status.set('private');
          return;
        }
        this.planner.set(planner);
        this.status.set('ready');
        this.sync.set(
          snap.metadata.hasPendingWrites ? 'saving' : snap.metadata.fromCache ? 'offline' : 'saved',
        );
        // Planners shared by someone else are not kept as "yours" on this device.
        if (this.access() !== 'viewer')
          this.backup.remember(
            planner,
            !snap.metadata.fromCache && !snap.metadata.hasPendingWrites,
          );
      },
      (error) => {
        if (error.code === 'permission-denied') {
          this.status.set('private');
        } else {
          this.errorMessage.set('Could not load your planner. Check your connection and reload.');
          this.status.set('error');
        }
      },
    );
  }

  /** Accepts a planner ID or a full link. */
  openFromInput(input: string): boolean {
    const id = parsePlannerId(input.trim()) ?? (isPlannerId(input.trim()) ? input.trim() : null);
    if (!id) return false;
    this.open(id);
    return true;
  }

  /**
   * Every new planner belongs to a Google account from the start, and is private.
   * It becomes the one the account opens if it is the first, or if `makeMain` is true.
   */
  async createPlanner(ownerUid: string, makeMain = false): Promise<void> {
    const ref = doc(collection(this.db, PLANNERS));
    // A brand new random ID, so this can never overwrite an existing planner.
    const write = setDoc(ref, {
      schemaVersion: 2,
      ownerUid,
      totals: {},
      leaves: {},
      updatedAt: serverTimestamp(),
    });
    this.open(ref.id);
    try {
      await write;
    } catch {
      this.say('Could not create a planner. Check your connection.');
      return;
    }
    try {
      if (makeMain) await setDoc(doc(this.db, USERS, ownerUid), { plannerId: ref.id });
      else await this.rememberForAccount(ownerUid, ref.id);
    } catch {
      this.say('Planner created, but not linked to your account yet. Keep its link.');
    }
  }

  // ---------- Editing ----------

  /** A tap on a work day. */
  tap(key: DateKey): void {
    if (!this.canEdit()) return;
    const current = this.leaves()[key];
    const next = nextValue(current, this.mode());
    if (this.remaining() - costOfChange(current, next) < 0) {
      this.say('Not enough leave left');
      return;
    }
    this.undoStack.update((s) => [...s.slice(-49), { key, previous: current ?? null }]);
    this.writeDay(key, next);
    trackOnce('planner-first-booking');
  }

  undo(): void {
    const steps = this.undoStack();
    const last = steps.at(-1);
    if (!last || !this.canEdit()) return;
    this.undoStack.set(steps.slice(0, -1));
    this.writeDay(last.key, last.previous);
  }

  setAllowance(days: number): void {
    const id = this.plannerId();
    if (!id || !this.canEdit() || !(days >= 0)) return;
    this.write(
      updateDoc(
        this.ref(id),
        new FieldPath('totals', String(this.year())),
        days,
        'schemaVersion',
        2,
        'updatedAt',
        serverTimestamp(),
      ),
    );
  }

  /** Replaces all bookings and allowances (used by "restore backup"). */
  replaceAll(data: Pick<Planner, 'leaves' | 'totals'>): void {
    const id = this.plannerId();
    if (!id || !this.canEdit()) return;
    this.undoStack.set([]);
    this.write(
      updateDoc(this.ref(id), {
        leaves: data.leaves,
        totals: data.totals,
        schemaVersion: 2,
        updatedAt: serverTimestamp(),
      }),
    );
  }

  /** Turns the view-only link on or off. Returns whether it worked. */
  async setShared(shared: boolean): Promise<boolean> {
    const id = this.plannerId();
    if (!id || !this.canEdit()) return false;
    if (this.sync() === 'offline') {
      this.say('You are offline. Connect first to change sharing.');
      return false;
    }
    try {
      const change = { shared, schemaVersion: 2, updatedAt: serverTimestamp() };
      const saved = await Promise.race([
        updateDoc(this.ref(id), change).then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), SHARE_WAIT_MS)),
      ]);
      // A lost connection leaves the change waiting, so do not claim it has happened.
      if (!saved) this.say('No connection. Sharing will change once you are back online.');
      return saved;
    } catch {
      this.say(
        shared
          ? 'Could not turn on sharing. Your planner is still private.'
          : 'Could not stop sharing. Check your connection and try again.',
      );
      return false;
    }
  }

  private writeDay(key: DateKey, value: DayValue | null): void {
    const id = this.plannerId();
    if (!id) return;
    // Only this one day is sent. Nothing else in the planner is touched.
    this.write(
      updateDoc(
        this.ref(id),
        new FieldPath('leaves', key),
        value ?? deleteField(),
        'schemaVersion',
        2,
        'updatedAt',
        serverTimestamp(),
      ),
    );
  }

  private write(pending: Promise<void>): void {
    this.sync.set('saving');
    pending.catch((e: { code?: string }) => {
      this.sync.set('error');
      this.say(
        e.code === 'permission-denied'
          ? 'You do not have permission to edit this planner'
          : 'Could not save. Your last change may be lost.',
      );
    });
  }

  // ---------- Google account ----------

  /**
   * Runs right after a Google sign-in.
   * If an older planner without an owner is open, ask whether it is theirs, even if the
   * account already has another planner: switching without asking would look like lost data.
   * It is never claimed without asking either: they may have opened it from a friend's link,
   * and claiming it would lock the friend out for good.
   * Otherwise, open the planner the account already has.
   */
  private async linkToGoogleAccount(): Promise<void> {
    const user = this.auth.user();
    if (!user || !this.auth.isGoogle()) return;
    const userRef = doc(this.db, USERS, user.uid);
    await this.whenSettled();
    try {
      const existing = await getDocFromServer(userRef);
      const savedId = existing.get('plannerId');
      const id = this.plannerId();
      const step = nextSignInStep({
        savedId: typeof savedId === 'string' ? savedId : null,
        openId: id,
        openPlanner: this.status() === 'ready' ? this.planner() : null,
        uid: user.uid,
      });
      switch (step) {
        case 'open-saved':
          this.open(savedId);
          this.say('Opened the planner saved to your Google account');
          return;
        case 'create':
          await this.createPlanner(user.uid);
          return;
        case 'already-mine':
          await setDoc(userRef, { plannerId: id });
          this.say('Planner saved to your Google account');
          return;
        case 'ask':
          this.claimQuestion.set(id);
          return;
        case 'stay':
          return;
      }
    } catch {
      this.say('Signed in, but could not link your planner. Check your connection and try again.');
    }
  }

  /** The answer to "is this planner yours?". Anything but a clear yes changes nothing. */
  async answerClaim(id: string, isMine: boolean): Promise<void> {
    this.claimQuestion.set(null);
    const user = this.auth.user();
    if (!isMine || !user || !this.auth.isGoogle() || id !== this.plannerId()) return;
    try {
      await updateDoc(this.ref(id), { ownerUid: user.uid, schemaVersion: 2 });
    } catch (e) {
      this.say(
        (e as { code?: string }).code === 'permission-denied'
          ? 'This planner has already been saved to another account.'
          : 'Could not save this planner to your account. Check your connection and try again.',
      );
      return;
    }
    try {
      const isMain = await this.makeMainIfFree(user.uid, id);
      this.say(
        isMain
          ? 'Planner saved to your Google account'
          : 'Saved. Your account already has another planner with bookings, so keep the link to this one.',
      );
    } catch {
      this.say('Saved to your account. Keep its link, in case your account opens another planner.');
    }
  }

  /** Opens the signed-in person's own planner, or starts one if they have none. */
  async openMine(): Promise<void> {
    const user = this.auth.user();
    if (!user || !this.auth.isGoogle()) return;
    try {
      const saved = (await getDocFromServer(doc(this.db, USERS, user.uid))).get('plannerId');
      if (typeof saved === 'string') this.open(saved);
      else await this.createPlanner(user.uid);
    } catch {
      this.say('Could not open your planner. Check your connection and try again.');
    }
  }

  /**
   * Makes this the planner the account opens, unless that would hide another one that has
   * bookings in it. Returns whether it did.
   */
  private async makeMainIfFree(uid: string, plannerId: string): Promise<boolean> {
    const userRef = doc(this.db, USERS, uid);
    const current = (await getDocFromServer(userRef)).get('plannerId');
    if (current === plannerId) return true;
    if (typeof current === 'string') {
      const other = await getDocFromServer(this.ref(current));
      const leaves = other.exists() ? plannerFromFirestore(current, other.data()).leaves : {};
      if (Object.keys(leaves).length > 0) return false;
    }
    await setDoc(userRef, { plannerId });
    return true;
  }

  /** Points the account at a planner, unless it already has one. */
  private async rememberForAccount(uid: string, plannerId: string): Promise<void> {
    const userRef = doc(this.db, USERS, uid);
    const existing = await getDocFromServer(userRef);
    if (typeof existing.get('plannerId') !== 'string') await setDoc(userRef, { plannerId });
  }

  // ---------- Helpers ----------

  /** Waits (up to 15 seconds) for the current planner to finish loading. */
  private async whenSettled(): Promise<void> {
    for (let i = 0; i < 60 && this.status() === 'loading'; i++) {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }

  say(text: string): void {
    this.notice.set({ text, at: Date.now() });
  }

  setYear(year: number): void {
    if (AVAILABLE_YEARS.includes(year)) this.year.set(year);
  }

  private ref(id: string): DocumentReference {
    return doc(this.db, PLANNERS, id);
  }

  private setUrl(id: string): void {
    const url = new URL(window.location.href);
    if (url.searchParams.get(URL_PARAM) === id) return;
    url.searchParams.set(URL_PARAM, id);
    // replaceState, so the back button does not fill up with old IDs
    window.history.replaceState(null, '', url);
  }
}

/** Decides what happens to the open planner after a Google sign-in. */
export function nextSignInStep(state: {
  /** The planner this Google account already uses, if any. */
  savedId: string | null;
  openId: string | null;
  /** The open planner, or null if it did not open. */
  openPlanner: Pick<Planner, 'ownerUid'> | null;
  uid: string;
}): SignInStep {
  if (state.openPlanner && !state.openPlanner.ownerUid) return 'ask';
  if (state.savedId && state.savedId !== state.openId) return 'open-saved';
  // They came to the plain address, so give them a planner of their own.
  if (!state.openId) return 'create';
  // A link that would not open: leave the explanation on screen instead of hiding it.
  if (!state.openPlanner) return 'stay';
  return state.openPlanner.ownerUid === state.uid ? 'already-mine' : 'stay';
}

/** `googleUid` is null unless they are signed in with Google. */
export function accessFor(
  planner: Pick<Planner, 'ownerUid'> | null,
  googleUid: string | null,
): Access {
  if (!planner?.ownerUid) return 'unclaimed';
  return planner.ownerUid === googleUid ? 'owner' : 'viewer';
}

/** Pulls the planner ID out of a link like ".../?uid=abc123". */
export function parsePlannerId(text: string): string | null {
  try {
    const id = new URL(text).searchParams.get(URL_PARAM);
    return id && isPlannerId(id) ? id : null;
  } catch {
    return null;
  }
}

export function isPlannerId(text: string): boolean {
  return /^[A-Za-z0-9_-]{10,128}$/.test(text);
}

function defaultYear(): number {
  const now = new Date().getFullYear();
  return AVAILABLE_YEARS.includes(now) ? now : AVAILABLE_YEARS[AVAILABLE_YEARS.length - 1];
}
