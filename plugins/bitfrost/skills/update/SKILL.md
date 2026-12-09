---
name: update
description: >-
  Use when the user asks to update BitFrost, install a new BitFrost version,
  choose or configure new BitFrost settings, or agrees to an update offered
  from the bitfrostInfo block.
---

1. Find bitfrost on PATH, then try the Command path from the BitFrost info context, then ~/.local/share/bitfrost/current/plugins/bitfrost/bin/bitfrostd. Use bitfrost or the installed path for every command, including after an update. Never use the Claude Code plugin cache, run git commands, or edit config.json by hand.

2. Run bitfrost version. If the user requested or agreed to an update, run BITFROST_DEFER_SETTINGS=1 bitfrost update without a terminal, using the command found in step 1. Give Bash a 10-minute timeout (600000 ms). Summarize the result in a line or two. If the helper is busy, say it will run the old copy until the user runs bitfrost restart when no subagent is running. If already up to date, say so and continue. If the update fails, report the error and stop. After a successful update, resolve the installed command again and rerun bitfrost version. For a settings-only request, go straight to planning after the version check.

3. Run bitfrost setup --plan and start an empty draft. Store each answer under the step's feature field and then its key field. Use those fields exactly and never substitute the feature id or title. For Auto mode, the draft key is autoMode. If there are no steps, go to step 5. While any step has answered false, ask up to four ready steps in one AskUserQuestion call. Make each question single-select. Use the step title as the header, the prompt followed by any help as the question, and each option's label and hint as its label and description. Truncate every AskUserQuestion header to 12 characters, including the save confirmation and the change picker.

   Put the option matching the current value first and append " (Recommended)" to its label. If there are more than four options, show the recommended one and the next three, list all labels in the question, and accept an exact typed label through Other. If there is only one option, add Cancel setup with the description "Leave these settings unsaved." Treat it as cancellation and keep it out of the draft. Map each selected label to its exact option value and preserve the JSON type in the draft.

   After each batch, run bitfrost setup --plan --answers - with the full draft on stdin. Use a quoted heredoc for every draft, including when applying. Replace the example body with the serialized JSON draft.

   ```bash
   bitfrost setup --plan --answers - <<'BITFROST_ANSWERS'
   {"autoMode":{"method":"orchestrator"}}
   BITFROST_ANSWERS
   ```

   In any dialog, a dismissal or empty answer counts as cancellation. If the user cancels, say the settings stay off and they can rerun the skill, then stop. If a typed Other label does not match, re-ask once. If it still does not match, or AskUserQuestion is unavailable, direct the user to bitfrost setup in a terminal and stop. If planning fails or returns unanswered steps with none ready, report the problem and stop.

4. Recap the choices in a short list and ask one AskUserQuestion with Save, Change something, and Cancel. For Change something, have the user select an answer in AskUserQuestion, or revisit it directly if there is only one. If there are more than four, show four options, list all labels in the question, and accept an exact label through Other. Remove the chosen answer, replan with the remaining draft, and resume the questions in step 3. Keep only answers listed and marked answered by the new plan. For Cancel, follow step 3's cancellation instructions.

   For Save, run bitfrost setup --apply --revision with the latest plan's revision as a quoted argument, followed by --answers - and the draft heredoc. On conflict, retry at most twice. For each retry, run --plan --answers - with the same draft, keep answers still listed and marked answered, ask only unanswered questions, and recap for confirmation before saving. If the second retry conflicts, report the conflict and stop. Report other apply errors and stop.

5. State the installed version and which settings the apply result says were saved, or say there were no new settings to save. If the installed plugin differs from this session's copy, tell the user that a new Claude Code session loads it. In the terminal CLI, /reload-plugins also loads it.
