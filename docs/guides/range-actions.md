# Working with a range

With the toolbar enabled, press Ctrl+G or Cmd+G inside the sheet, enter
`B2:C5` and press Enter. The status shows the sheet, address and save state.
The host can also call `navigate(sheetId, address)` on the component.
The current tab remembers the address for the same drive, node, workbook and
generation. A missing sheet or out-of-bounds range is ignored on reopen.

| Action | Univer interaction | Owner command and scope |
| --- | --- | --- |
| Go to a range | Activate the sheet, set the active range and scroll | Local selection. Presence can display it to collaborators. |
| Filter a column | Compare displayed text of visible rows, then activate a matching address | Local list with 20 results per page. No hidden-row edits. |
| Paste a rectangular selection | Validate dimensions, editability, visibility, merges and array results, then set the full range | One shared `set_values` in snapshot mode. Single values can use typed commands. |
| Fill down | Select a single column including its first value. Press Ctrl+D or Cmd+D. Relative formula references move with the destination. | Snapshot only. One exact-base request with `set_values` or up to 64 `set_formula` commands. |
| Sort a table | Select a bound column and use ascending or descending order | Snapshot only. Shared `sort_table` with table and column IDs. The selected record follows its row ID. |

For a bound column the local list includes matching table members. Outside
a table it searches the first column of the selected rectangle. Use Back to
selection to return. A new snapshot clears the list. At most 10,000 rows are
searched. The filter text and results stay in memory. Filtering requires a
visible column. Pasting and filling require visible destinations and filling
also requires a visible source. The toolbar refuses to sort a table with
hidden columns or hidden records. A failed check leaves all destinations
unchanged. Workbook permissions and owner command checks remain authoritative.

Sorting moves the bound cells and IDs of one table together. If another
table uses any of those cells for a header or record, the owner refuses
the sort. Tables in separate columns can still be sorted independently.
