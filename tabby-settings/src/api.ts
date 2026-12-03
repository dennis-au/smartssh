/**
 * Extend to add your own settings tabs
 */
export abstract class SettingsTabProvider {
    id: string
    icon: string
    title: string
    weight = 0
    prioritized = false
    /**
     * The pane Settings opens on when the operator did not name one (toolbar ⚙ / Ctrl+,). At most one
     * provider should set it; the newest first match wins. Without a flag the page keeps its historical
     * behaviour and opens on Application.
     */
    defaultActive = false

    getComponentType (): any {
        return null
    }
}
