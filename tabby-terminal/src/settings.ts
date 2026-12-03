import { Injectable } from '@angular/core'
import { SettingsTabProvider } from 'tabby-settings'

import { AppearanceSettingsTabComponent } from './components/appearanceSettingsTab.component'
import { TerminalSettingsTabComponent } from './components/terminalSettingsTab.component'
import { ColorSchemeSettingsTabComponent } from './components/colorSchemeSettingsTab.component'
import { HermesConnectionSettingsTabComponent } from './components/hermesConnectionSettingsTab.component'
import { TranslateService } from 'tabby-core'

/**
 * Settings → 「Hermes 連線」: which existing Hermes profile this app talks to, over the HTTP relay.
 * Kept in its own tab so the connection choice is one screen, not buried in Terminal's options.
 */
/** @hidden */
@Injectable()
export class HermesConnectionSettingsTabProvider extends SettingsTabProvider {
    id = 'smartssh-hermes'
    icon = 'plug'
    title = this.translate.instant('Hermes 連線')
    weight = -10
    /** An unqualified 「設定」 opens here: relay URL, profile and credential are the product's screen. */
    defaultActive = true

    constructor (private translate: TranslateService) { super() }

    getComponentType (): any {
        return HermesConnectionSettingsTabComponent
    }
}

/** @hidden */
@Injectable()
export class AppearanceSettingsTabProvider extends SettingsTabProvider {
    id = 'terminal-appearance'
    icon = 'swatchbook'
    title = this.translate.instant('Appearance')
    prioritized = true

    constructor (private translate: TranslateService) { super() }

    getComponentType (): any {
        return AppearanceSettingsTabComponent
    }
}

/** @hidden */
@Injectable()
export class ColorSchemeSettingsTabProvider extends SettingsTabProvider {
    id = 'terminal-color-scheme'
    icon = 'palette'
    title = this.translate.instant('Color scheme')

    constructor (private translate: TranslateService) { super() }

    getComponentType (): any {
        return ColorSchemeSettingsTabComponent
    }
}

/** @hidden */
@Injectable()
export class TerminalSettingsTabProvider extends SettingsTabProvider {
    id = 'terminal'
    icon = 'terminal'
    title = this.translate.instant('Terminal')
    prioritized = true

    constructor (private translate: TranslateService) { super() }

    getComponentType (): any {
        return TerminalSettingsTabComponent
    }
}
