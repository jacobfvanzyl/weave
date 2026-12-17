# Cell inputs in Coppermind

[WVE-295](https://linear.app/jacobfvanzyl/issue/WVE-295/plan-file-based-notes-apple-pencil-canvases-and-notebooks-in-weave) · 15 December 2026 · [Notes in Weave](file-based-notes-in-weave.md)

**A cell can use a value or piece of content from another cell.** The person can see what it used and what changed. The interactions and file entries below are a proposal to try.

## From a sentence to a result

I write “The wall is 180 cm wide. I want to centre three 30 cm frames above the desk.” A week later I need the measurement for a calculation.

1. Select **180 cm** and choose **Name value → Wall width**. Keep writing in the same text cell. The two measurements in the sentence have different meanings. I chose the one I want.
2. Add a standalone **Gap** value of **6 cm**. I expect to adjust it often. It can move independently on Canvas.
3. Add a formula called **Spare width**. Pick *Wall width* and *Gap* from the input picker. The formula reads `Wall width − 3 × 30 cm − 2 × Gap`. The result is **78 cm**.
4. In a Python cell choose **Add input → Spare width**. Call it `spare_cm` here. Review the number, unit and destination, then run `margin = inputs["spare_cm"] / 2` and print the result. Choose **Keep result** to record the original decision independently.
5. Correct the sentence to **186 cm**. Show the change at the affected result, even if the source is in another note or hidden inside a folded Section.

| What I see | Before | After correction | After I run Python again |
| --- | --- | --- | --- |
| Wall width | 180 cm | 186 cm | 186 cm |
| Spare width | 78 cm | 84 cm | 84 cm |
| Margin per side | 39 cm | **39 cm · Input changed** | 42 cm |
| Input used by the saved run | 78 cm | 78 cm, now 84 cm | 84 cm |
| Earlier decision I kept | 39 cm | 39 cm | 39 cm |

The arithmetic is deliberately simple so the difference is visible. For an actual hanging plan a second formula would do. Use Python when the calculation needs a library, a dataset or a longer analysis.

## Writing with results

**Trace is the default.** Tap a live value to see which cell produced it and which inputs it used. Open that cell to change the calculation. Typing over the displayed value never silently disconnects it or writes back to the source.

I want the last line of my note to say “Leave **39 cm** on each side.” I could insert the saved margin as a value in that sentence. Tapping **39 cm** reveals the source and the changed input. It becomes **42 cm** when I rerun the calculation. If I have already drilled the holes, I can freeze just that occurrence. The shopping list can keep following the calculation.

For this to work the Python cell has to offer `margin` as a named output in cm. Choose **Share output → margin → cm** at run time and save the value with that run. The sentence follows that output ID across runs. If a later run omits it, show the last value as unavailable. The example file below stops at the printed result so the distinction is easy to test.

## Making a connection

**On Page**, open the destination's input list, pick a source, and preview what will be used. A source's **Used by** list jumps back to each consumer. From a selection, **Use as input** offers existing destinations or a new formula, calculation or Thread prompt. A new Thread [can start without a Session](coppermind-weave-references.md#where-new-work-starts).

**On Canvas**, drag from a value to a destination's input, or use the same picker with touch or keyboard. Show the path when either end is selected. A normal drawn arrow carries no data. A Pencil stroke remains ink. Removing an arrow used for decoration has no effect on a calculation. Show **Disconnect input** separately from **Remove from Canvas**.

| Source | What another cell could use |
| --- | --- |
| Text | The whole passage, an explicit selection or a named value. Changing unrelated prose leaves a named measurement alone. A plain selection is a snapshot until I name it. |
| Ink | A preview or chosen crop, with its bounds and drawing revision. The original strokes stay in the note. No transcription is implied. |
| Formula or value | A number and unit. Convert compatible units at the input. Explain a mismatch before running. |
| Code | A selected saved output, such as a table or image. A chart can redraw from a table. To expose a numeric result, name it explicitly. Never guess which number in a printout matters. |
| Thread | A completed [answer reference](coppermind-weave-references.md#what-travels-with-the-file). A newer answer can change an input. |
| Terminal | An explicitly copied selection. Leave a live terminal's screen and scrollback outside the dependency graph. |

**Three different choices.** A link takes me to the source. A live reference lets me edit it here. An input lets another cell use a specific part. Editing the calculation leaves the source untouched. **Freeze input** keeps the current value for this consumer. **Keep result** preserves an output. Neither changes the source or what other cells follow.

**Across notes**, pick *Studio → Wall → Wall width* directly. The device resolves the selected value from its local copy or the Dispatcher, which can also find the notes that use it. Save the source note ID, cell ID, value ID and a labelled snapshot of just the selected content. A copied Section reconnects inputs within the copy and freezes outside inputs by default. Offer to keep selected connections live.

## What can update by itself?

Try instant local arithmetic and charts over saved data. Limit formulas to built-in operations on declared inputs, with no arbitrary code, network, files, clock or access to the note library. Show the updated result without waking a Host. Expensive or unsupported operations belong in a code cell.

For code, **Run** reads one consistent set of inputs. Rebuild the cell's `inputs` dictionary for each execution. Pass values as data. Avoid inserting note text into executable source. Ordinary Python variables can still be shared across a Page's kernel.

For a Thread, show the selected context alongside the prompt. If a source changes after review, show the difference before **Send**. A correction never sends a follow-up, types into a Terminal or executes a notebook. If I send my sketch and the width, Pi and the model receive that crop and measurement. The rest of the note stays private. Label an earlier answer with the context used for that turn. Only the next completed answer replaces it in a following answer reference. A response to an unrelated prompt has its own context.

**Run all** keeps [Page order](file-based-notes-in-weave.md#run-code-on-page). Resolve local formulas as needed. If an input needs a fresh result from later on Page, stop before sending any code and offer to reorder, run the producer separately or use an explicitly frozen result. Never execute a hidden dependency in another note. A chart of an old code result keeps that result's warning until the producer runs successfully.

## When inputs change

- **Compare the content used.** Save the input names, source IDs, exact submitted values or asset digests, units, code digest and execution ID. A moved card, a renamed source or an edit to unrelated text leaves the result alone. If a value returns to its previous amount in the expected unit, the inputs match again. Kernel state and external files can still differ.
- **Keep the last result legible.** A change during execution belongs to the next run. Display a late result with the inputs it actually used. Ignore duplicate delivery and keep newer results in place. A failed or cancelled run never replaces the last success with a fresh-looking value.
- **Break loops visibly.** Before accepting a connection, show the path if it would create a cycle. Offer to freeze one value. Recheck after sync. A cycle in ordinary links is fine.
- **Follow the actual values.** A sentence may provide the wall width and display the margin it helped calculate. The width is independent of that displayed margin. Passing the whole sentence back into the same calculation would create a loop.
- **Keep a missing input visible.** Distinguish an unverified offline copy from a deleted source or conflicting edits. Show the last value with its origin and offer to reconnect or use a saved copy explicitly. Never substitute zero. Local arithmetic can continue on a clearly labelled snapshot.
- **Respect identity.** Whole-cell references keep the [first part by default](file-based-notes-in-weave.md#try-a-split). Try keeping a value ID unique within its note. When the sentence moves to the second half, resolve the same value there and update the containing cell ID. If an edit destroys the measurement, ask for a replacement. Never guess from a nearby number.

## Inspect the file

[Download the example](notes-example/spacing-inputs.cpr). Extract it as a ZIP. Open `read.html` for a standalone reading copy. This is a separate worked example of the moment **after the correction and before rerunning Python**. The [original example](file-based-notes-in-weave.md#inspect-a-real-example) still has its independent measurement and literal Python inputs.

- In `document.json`, `wall` owns the text. Its named value `v-wall` marks the half-open range `[12, 18)` in Unicode code points. The range locates the text in this revision only. The editor tracks the selection through edits and writes its updated range on save. Consumers use the value ID. The standalone cell `gap` owns its number directly.
- The formula `spare` names its two inputs and records an output of 84 cm. In `margin`, `inputs.spare_cm` follows that output. The separate `lastRun.inputs.spare_cm` records 78 cm. The local names in a formula or Python cell survive a rename of the source.
- `spacing.canvas` shows the four cells and their connections. The manifest owns the input definitions. Reading the exported Canvas or Markdown alone requires no computation.
- `spacing.ipynb` includes a visible setup cell with the exact saved inputs, followed by the Python cell and its saved output. Run both to reproduce 39 cm. Change `spare_cm` to 84 and run both to get 42 cm. Treat imported values as local data until the person explicitly reconnects a source.

The [old Coppermind code cell](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/packages/client/src/lib/coppermind-code-cell.ts#L34-L44) saved code, outputs and execution status. This proposal adds the record of what the code consumed. The sample exercises portable files. A production evaluator, a kernel on a chosen Computer and device sync still need implementation.
