# SmartSSH v1.0.261 — de-identified acceptance summary

25 checks · 19 PASS · 5 FAIL · 1 SKIP

| Step | Description | Expected | Observed | Result |
|---|---|---|---|---|
| S1 | ZIP-tree launch | Hash-matched extracted binary usable within 30 s. | No usable window at the 53.088 s cold-launch check. Warm windows appeared in 4.790 s and 4.330 s; foreground readiness was confirmed at 92.732 s and 26.601 s, respectively. Original gate remains failed. | FAIL |
| S2 | Portable state | Fresh adjacent data written with working directory elsewhere. | Fresh adjacent app data written; separate settings storage did not contain prior data. | PASS |
| S3 | Five work areas | Five visible non-overlapping areas; collapse and restore each reflow within 2 s. | Five areas verified. Collapse and restore took 300 ms and 97 ms. | PASS |
| S4 | Settings controls | Three connection groups plus a separate allowlist open within 5 s; credential field masked. | Settings and input masking verified; opened in 425 ms. | PASS |
| S5 | Invalid credential feedback | Uncommitted invalid credential gives auth failure within 10 s; no green status. | Original probe returned a prerequisite warning in 199 ms, not an auth verdict. A later probe reached HTTP 401, but the visible auth error was not verified. | FAIL |
| S6 | Valid connection | Valid selection can be saved and a subsequent probe returns HTTP 200 in 10 s. | First save did not complete. After retry and reopening, HTTP 200 and visible success in 110 ms; no credential re-entry. | PASS |
| S7 | Empty allowlist denial | Empty policy refuses the authorized test destination within 5 s. | Target denied in 3.137 s; no remote prompt. | PASS |
| S8 | Allowlist create | Add exactly the authorized tuple, save and read it back. | The single intended rule persisted; empty warning cleared. | PASS |
| S9 | Real app SSH | App profile produces a live SSH prompt within 20 s; destination verified. | Prompt reached within 10.284 s and shell confirmed expected destination identity. | PASS |
| S10 | Terminal input and output | Exact markers appear within 3 s, including UTF-8 rendering. | Exact ASCII and UTF-8 markers verified in 985 ms and 1371 ms. | PASS |
| S11 | Terminal resize | PTY size changes within 3 s after resize; shell remains responsive. | PTY size changed from 36 by 203 to 28 by 151. New output arrived within 1.844 s of resize; shell remained responsive. | PASS |
| S12 | Clipboard | Select terminal output and copy the exact marker. | The copied output exactly matched the selected marker. | PASS |
| S13 | Allowlist update | New policy applies without restart and restored rule admits a new session. | Denial in 3.379 s; original rule restored and prompt reached in 19.321 s on the same process. | PASS |
| S14 | Allowlist delete | After deleting last row, connection is denied and empty policy survives restart. | Empty policy persisted across an app restart and refused the approved target, but visible denial took 5.137 s against a 5 s cutoff. | FAIL |
| S15 | Restart persistence | Saved policy and selection survive an app restart and permit a new SSH shell. | Policy and connection selection persisted across a graceful restart; a fresh SSH prompt appeared in 17.131 s. | PASS |
| S16 | Settings activation | After saving, same-process relay registration and fresh context within 30 s. | Registration observed after 1.717 s; HTTP 200 metadata by 21.520 s. Endpoint switching was not tested. | PASS |
| S17 | Metadata freshness | Exact live tab reports fresh, increasing counters; no raw text. | Metadata refreshed in 756 ms, with line count 5 to 6, trusted prompt, heartbeat age 2.419 s and no terminal text. Remote identity omitted port and user fields required by this test. | FAIL |
| S18 | Consent decline | Explicit decline leaves no terminal text and produces the documented response. | Consent appeared after 764 ms. A simulated test-operator decline produced HTTP 409 with no terminal text. | PASS |
| S19 | One-time consent | One authorized read succeeds and the next read refuses without retaining text. | No clean synthetic window with a verified marker was available at the cutoff. No one-time text read was attempted. | SKIP |
| S20 | Proposal pending | A benign proposal is visible but does not execute without approval. | Proposal appeared in 566 ms with accessible controls. It remained pending for 5.2 s with no execution marker. | PASS |
| S21 | Proposal execution | An explicit human approval leads to one exact terminal marker. | First pointer delivery was not confirmed. On a single retry, a native left click produced HTTP 200 executing; the same proposal read back as executing, and its unique output appeared once within 1.932 s. | PASS |
| S22 | Proposal rejection | Explicit UI rejection is recorded; output absent and shell still usable. | A simulated test-operator rejection was confirmed in 178 ms; no execution marker after 15 s and the shell remained responsive. | PASS |
| S23 | Scoped offline state | Only app transport isolated; app reports offline and existing shell remains usable. | App-only relay isolation produced a visible offline state in 1.105 s; the existing shell stayed responsive. | PASS |
| S24 | Scoped recovery | Same process and tab recover with new metadata within 30 s. | Same process and tab recovered in 1.797 s. HTTP 200 and fresh metadata verified. | PASS |
| S25 | Local versus remote identity | Local shell and remote shell register distinctly with correct scope. | Local and remote tabs registered separately; local registration took 3.425 s. Remote identity lacked its required port and user fields. | FAIL |
