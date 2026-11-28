import { Component, Input } from '@angular/core'
import { NgbActiveModal } from '@ng-bootstrap/ng-bootstrap'

/**
 * The consent dialog for one terminal-text read (contract v3).
 *
 * It renders only the fields of consentPrompt() (smartssh/app/relayWork.mjs) — title, body, allow,
 * decline — so the wording the person reads is the frozen copy that relayWork.test.mjs asserts,
 * never a second copy in the template. The dialog closes with the literal `true` only from
 * 「允許讀取一次」; a 拒絕 click closes with `false`, and Esc / the close box dismisses it, which
 * rejects the opener's promise (the port in smartssh/app/consentDialog.mjs treats that as a
 * decline). Nothing here can open the text path on its own: without this dialog the app declines.
 */
@Component({
    selector: 'smartssh-consent',
    template: `
    <div class="modal-header">
        <h4 class="modal-title">{{ prompt?.title }}</h4>
    </div>
    <div class="modal-body">
        <p class="smartssh-consent-body" style="white-space: pre-line">{{ prompt?.body }}</p>
    </div>
    <div class="modal-footer">
        <button class="btn btn-secondary" type="button" (click)="decline()">{{ prompt?.decline }}</button>
        <button class="btn btn-primary" type="button" (click)="allow()">{{ prompt?.allow }}</button>
    </div>
    `,
})
export class SmartSSHConsentComponent {
    @Input() prompt: any

    constructor (
        private modalInstance: NgbActiveModal,
    ) { }

    allow (): void {
        this.modalInstance.close(true)
    }

    decline (): void {
        this.modalInstance.close(false)
    }
}
