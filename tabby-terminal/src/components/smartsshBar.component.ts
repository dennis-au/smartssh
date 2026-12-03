import { Component, Input, Output, EventEmitter, OnChanges } from '@angular/core'
import { barModel, elementPolicy } from '../../../smartssh/core/barModel.mjs'
import { escapeHint } from '../../../smartssh/core/escapeSkip.mjs'

/**
 * The SmartSSH approval bar.
 *
 * Rendering rules come from one pure model (smartssh/core/barModel.mjs), so "this state has no
 * approve control" is enforced by the model and its unit tests, not by this template. Anything
 * the model does not list is simply not rendered — a control that does not exist cannot be
 * pressed in the wrong state.
 *
 * Layout contract (designer v19 / UI redesign t_1660fd9e): the element is the third row of the
 * pane, in normal flow, never sticky and never an overlay. No proposal => the host does not render
 * this component at all; a terminal state keeps it mounted and collapses its height, so xterm
 * resizes once, not twice.
 *
 * Visual contract: 56px minimum height, 10px radius, panel background with a 1px border and a
 * shadow; the command is 14px monospace wrapped to at most three lines; the three primary actions
 * (批准 / 略過 / 全文) sit on the right with hover, active and focus-visible states. A finished
 * proposal loses 批准 entirely and shows a success chip reading `已執行 · HH:MM:SS`.
 */
@Component({
    selector: 'smartssh-bar',
    template: `
    <section class="smartssh-bar"
             id="proposal-bar"
             role="region"
             aria-label="SmartSSH proposal bar"
             [attr.data-state]="attrs['data-state']"
             [attr.data-risk]="attrs['data-risk']"
             [attr.data-gate]="attrs['data-gate']"
             [attr.data-gate-reason]="attrs['data-gate-reason']"
             [attr.data-auto-run]="attrs['data-auto-run']"
             [attr.data-viewport]="attrs['data-viewport']"
             [attr.data-cause]="attrs['data-cause']"
             [attr.data-exit-code]="attrs['data-exit-code']"
             [attr.data-terminal]="attrs['data-terminal']"
             [class.is-done]="!!statusLine"
             aria-live="off">
        <div class="bar-lead">
            <span class="badge">Hermes 提案</span>
            <!--
              A finished proposal is a read-only summary (\"已執行 · 09:49:30\"). The service owns the
              sentence and the outcome; the chip is what proves, in the DOM, that the bar left the
              approvable state instead of leaving the operator to judge it from a screenshot
              (t_e08d1bf0). No approve control exists in a finished state — barModel() lists none.
            -->
            <span class="chip done-chip" *ngIf="statusLine" role="status" [attr.data-terminal]="terminalOutcome">{{ statusLine }}</span>
            <span class="chip risk-chip" *ngIf="!statusLine && riskLabel">{{ riskLabel }}</span>
            <span class="tm" *ngIf="time && !statusLine">{{ time }}</span>
        </div>

        <button class="cmd" type="button" [title]="command"
                [attr.aria-label]="'指令：' + command"
                [class.dim]="!!statusLine">{{ command }}</button>

        <div class="bar-acts">
            <button *ngIf="has('approve')" class="btn approve" aria-label="批准（Approve）" (click)="approve.emit()">批准 <kbd>Enter</kbd></button>
            <button *ngIf="has('confirm_code')" class="btn danger" aria-label="輸入確認碼（Confirm code）" (click)="approve.emit()">確認碼</button>
            <button *ngIf="has('run_now')" class="btn approve" aria-label="即刻執行（Run now）" (click)="runNow.emit()">即刻跑</button>
            <button *ngIf="has('cancel')" class="btn skip" aria-label="取消倒數（Cancel）" (click)="cancel.emit()">停 <kbd>Esc</kbd></button>
            <button *ngIf="has('reject')" class="btn skip" aria-label="略過（Skip · 拒絕）" (click)="reject.emit()">略過 <kbd>Esc</kbd></button>
            <!--
              G7: the button always had a <kbd>Esc</kbd>, but with the cursor in the terminal Esc
              went to the pty and the bar never heard it. Say the shortcut out loud, and only in the
              state where pressing it really does 略過 (escapeHint() is the same decision the key
              handler uses).
            -->
            <span class="esc-hint" *ngIf="escHint" role="note" [attr.data-esc-hint]="escHint">{{ escHint }}</span>
            <button *ngIf="has('ctrl_c')" class="btn warn" aria-label="送出 Ctrl+C（Interrupt）" (click)="ctrlC.emit()">Ctrl+C 斷</button>
            <button *ngIf="has('reset_token')" class="btn danger" aria-label="重設 token（Reset token）" (click)="resetToken.emit()">重設 token <kbd>T</kbd></button>
            <button *ngIf="has('retry')" class="btn skip" aria-label="重試（Retry）" (click)="retry.emit()">重試 <kbd>R</kbd></button>
            <button *ngIf="has('copy_diag')" class="btn skip" aria-label="複製診斷（Copy diagnostics）" (click)="copyDiag.emit()">複製診斷 <kbd>C</kbd></button>
            <button *ngIf="has('ask_again')" class="btn skip" aria-label="再問一次（Ask again）" (click)="askAgain.emit()">再問 <kbd>R</kbd></button>
            <button *ngIf="has('expand')" class="btn ghost" aria-label="全文（Full text）" (click)="expand.emit()">全文 <kbd>F</kbd></button>
            <button *ngIf="has('dismiss')" class="btn ghost" aria-label="收起提案（Dismiss）" (click)="dismiss.emit()">收 <kbd>Esc</kbd></button>
        </div>

        <div class="bar-detail" *ngIf="why || refusal">
            <span class="why" *ngIf="why">{{ why }}</span>
            <!-- A refused click (unarmed, wrong tab) must say so: silence is what a dead button looks like. -->
            <span class="why refusal" *ngIf="refusal" role="alert" [attr.data-refusal]="refusalReason">{{ refusal }}</span>
        </div>
    </section>
    `,
    styleUrls: ['./smartsshBar.component.scss'],
})
export class SmartSSHBarComponent implements OnChanges {
    @Input() model: any
    @Output() approve = new EventEmitter<void>()
    @Output() runNow = new EventEmitter<void>()
    @Output() cancel = new EventEmitter<void>()
    @Output() reject = new EventEmitter<void>()
    @Output() ctrlC = new EventEmitter<void>()
    @Output() resetToken = new EventEmitter<void>()
    @Output() retry = new EventEmitter<void>()
    @Output() copyDiag = new EventEmitter<void>()
    @Output() askAgain = new EventEmitter<void>()
    @Output() expand = new EventEmitter<void>()
    @Output() dismiss = new EventEmitter<void>()

    attrs: Record<string, string> = {}
    controls: string[] = []
    policy = 'absent'

    get command (): string { return this.model?.command ?? '' }
    get why (): string { return this.model?.why ?? '' }
    get time (): string { return this.model?.time ?? '' }
    /** Why the last 批准 click did not execute (the service owns the sentence, not the template). */
    get refusal (): string { return this.model?.refusalMessage ?? '' }
    get refusalReason (): string { return this.model?.refusal ?? '' }
    /** The read-only outcome of a finished proposal, e.g. `已執行 · 09:49:30` ('' while live). */
    get statusLine (): string { return this.model?.statusLine ?? '' }
    get terminalOutcome (): string { return this.model?.terminal ?? '' }
    /** Whether this model still offers 批准. False once the proposal has run (t_e08d1bf0). */
    get canApprove (): boolean { return this.controls.includes('approve') }

    /**
     * G7: 「Esc＝略過」, shown only where Esc really skips. The string comes from the same decision
     * the terminal's keydown handler uses (core/escapeSkip.mjs), so the bar can never advertise a
     * shortcut the key handler refuses.
     */
    get escHint (): string {
        if (!this.model) return ''
        try {
            return escapeHint({ state: this.attrs['data-state'], controls: this.controls, proposalId: this.model.proposalId })
        } catch {
            return ''
        }
    }

    get riskLabel (): string {
        return { read: '讀取', write: '寫入', danger: '危險' }[this.model?.risk] ?? ''
    }

    get hintKeys (): string {
        const map: Record<string, string> = {
            proposed: this.model?.risk === 'danger' ? '確認碼 · Esc' : 'Enter · Esc',
            counting: 'Esc 停',
            executing: 'Ctrl+C 斷',
            rejected: 'Esc · R',
            aborted: 'Esc · R',
            expired: 'Esc · R',
            offline: this.model?.cause === 'token' ? 'T · C · Esc' : 'R · C · Esc',
        }
        return map[this.attrs['data-state']] ?? ''
    }

    ngOnChanges (): void {
        if (!this.model) { this.attrs = {}; this.controls = []; this.policy = 'absent'; return }
        const built = barModel(this.model)
        this.attrs = built.attrs
        this.controls = built.controls
        this.policy = elementPolicy(built.attrs['data-state'], true)
    }

    has (control: string): boolean { return this.controls.includes(control) }
}
