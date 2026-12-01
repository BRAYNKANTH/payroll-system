// The "How do I…" guides on the Help page: what to do, in order, for each kind of user, and where to fix each kind of mistake.
// Each guide is [title, [steps], [link path, link label]]. A step is plain text; the words in the menu match the menu exactly.
export const ADMIN_GUIDES = [
  ["Set up a new hub", ["Hubs → Add hub. Give it a code and a name.", "Employees → Add employee. Add the hub's coacher and its sellers, and pick the hub for each.", "Users & roles → give the coacher a login.", "Send stock to hubs → open the hub → Send stock."], ["/hubs", "Open Hubs"]],
  ["Add a new manager and a team behind them", ["Employees → Add employee. Set Position to Manager and fill in the hub, pay terms and bank details.", "Add each team member the same way and pick the manager in Team of. Their sales then count in the manager's pay.", "To move someone who already exists, open them and change Team of.", "If the manager needs to sign in, add a login under Users & roles."], ["/employees", "Open Employees"]],
  ["Add products and put stock in the office", ["Products & office stock → Add product, or Import from Excel (a sample template is there).", "Open the product and add the pieces received. Fix a wrong number with Edit on that stock line."], ["/products", "Open Products"]],
  ["Send stock to a hub", ["Send stock to hubs → tap the hub → Send stock → pick products and pieces.", "Wrong number? Open the hub again and press Edit (or Take back) on that delivery. It cannot go below what the coacher has already given to sellers."], ["/hub-stock", "Open Send stock to hubs"]],
  ["Check how the day went", ["Dashboard → the To do card shows days not entered, sellers without stock and cash to verify.", "Cash handover → check what each hub handed over and approve it.", "Live sales shows what is being sold now."], ["/", "Open Dashboard"]],
  ["Close the month and pay", ["Dashboard shows the month checklist. Work down it from the top.", "Salaries → Work out salaries. Look at anything flagged and approve or reject it.", "Close month. This locks the month's sheets and makes payslips final.", "Mark as paid, or open a person to record a part payment. A wrong payment can be edited or removed."], ["/payroll", "Open Salaries"]],
  ["Open a closed month to fix a mistake", ["Salaries → pick the month → Reopen month.", "Type why. A backup is made first and the reason is kept in the Audit trail.", "Correct the sheets, then Close month again. Only the latest closed month can be reopened first."], ["/payroll", "Open Salaries"]],
  ["Get back something that was deleted or changed", ["Audit trail → find the row (filter by record type or person).", "Press Put back (a deleted record) or Set back to this (a changed one).", "A product deleted with its stock: Products & office stock → Deleted products → Restore."], ["/audit", "Open Audit trail"]],
  ["Record damaged stock in the office", ["Damaged stock → Record damaged → choose the product, pieces and reason.", "Wrong record? Edit it, or Put back to return the pieces to stock."], ["/damaged", "Open Damaged stock"]],
  ["Back up the data", ["Settings → Backup → Download backup. A copy is also made automatically every day and before risky actions; those are listed under Automatic backups."], ["/settings", "Open Settings"]],
];

export const COACHER_GUIDES = [
  ["Morning: give stock to the sellers", ["Give & collect stock → open a team → press Give stock on each seller → pick products and pieces → Give stock.", "Anything a seller did not return yesterday is still with them, so only top up who needs more.", "Wrong number? Press the pencil on the piece to change it, or the x to take it back."], ["/morning", "Open Give & collect stock"]],
  ["During the day: enter or fix sales", ["Daily sheet shows each seller. Type the sales and the cash handed in.", "Press Products on a row to enter what was sold product by product.", "Live sales: confirm the days sellers entered themselves."], ["/daily", "Open Daily sheet"]],
  ["Evening: collect unsold stock", ["Give & collect stock → Return unsold (evening).", "Tick each seller who came back. The pieces they hold are filled in; lower a number if they brought back less.", "Return to hub. The pieces go back into the hub's stock for tomorrow."], ["/morning", "Open Give & collect stock"]],
  ["Evening: record the cash", ["Cash handover → enter what the hub hands to the office. The expected cash is 90% of the sales.", "Cash book → Add entry for what was spent, salaries paid from cash, or cash a manager took."], ["/handovers", "Open Cash handover"]],
  ["Damaged or expired stock", ["Damaged stock → Record damaged → In the hub, or With a seller.", "Pick the product, pieces and reason. Wrong record? Edit it or Put back."], ["/damaged", "Open Damaged stock"]],
  ["Once a week: count the stock", ["Weekly stock check → count what is here and type it in. The difference is what is missing, valued at the selling price."], ["/week-stock", "Open Weekly stock check"]],
];

export const MANAGER_GUIDES = [
  ["Sell and see my sales", ["My page → Sell: pick a product and the pieces. The sale is added to your day.", "Team sales shows how your team is doing this month."], ["/me", "Open My page"]],
  ["Give stock to my team", ["Give & collect stock → press Give stock on a seller. Unsold pieces can be returned in the evening."], ["/morning", "Open Give & collect stock"]],
];

// What went wrong → where it is fixed → what happens.
export const MISTAKES = [
  ["Wrong pieces sent to a hub", "Send stock to hubs → open the hub → Edit or Take back", "The hub's stock changes. It cannot go below what was already given to sellers."],
  ["Wrong pieces added to the office stock", "Products & office stock → open the product → Edit on that stock line", "The office stock changes. It cannot go below what was already sent or lost."],
  ["Wrong pieces given to a seller", "Give & collect stock → the pencil on that piece, or the x to take it back", "The hub and the seller's stock change. It cannot go below what the seller sold."],
  ["Wrong pieces handed back by a seller", "Give & collect stock → the pencil or x on the Returned piece", "The hub and the seller's stock change."],
  ["Wrong damaged record", "Damaged stock → Edit, or Put back", "The pieces go back into that stock or leave it."],
  ["Wrong cash book entry", "Cash book → Edit or Remove", "The cash in hand is worked out again."],
  ["Wrong salary payment", "Salaries → open the person → Edit or remove the payment", "The paid and left amounts change."],
  ["Wrong sale entered", "Daily sheet → change the row (or Products on the row)", "The cash and pay follow. A closed month needs the admin to reopen it."],
  ["Something deleted by mistake", "Audit trail → Put back. A product: Products & office stock → Deleted products → Restore", "The record comes back as it was."],
  ["A closed month has a mistake", "Salaries → Reopen month (admin)", "The month opens again with a backup and a reason kept."],
  ["Not sure who changed what", "Audit trail", "Shows who, when and the old and new values."],
];
