// What each role may do in the warehouse app. ADMIN acts directly; MANAGER,
// STAFF and WAREHOUSE can prepare stock-affecting actions but they only take
// effect once an admin approves (dashboard or email link). ACCOUNTANT is
// read-only on stock but owns the money side (rates, costs).
//
// PRICE_SYNC (pushing prices to the store) and IMPORT (spreadsheet loads) are
// "always approval": even the admin who submits them must approve them as a
// separate step, from the page or the email link.
//
// DELETE_RECORD (removing a unit, location, supplier… with a snapshot kept) is the one
// action an admin OR a manager may do without approval, and either may approve.
export type WarehouseAction =
  | "PO_SUBMIT" | "PO_RECEIVE" | "TRANSFER" | "ADJUSTMENT" | "STORE_INVOICE"
  | "PRODUCT_SAVE" | "PRICE_SYNC" | "IMPORT" | "RELOCATE" | "DELETE_RECORD"
  | "PO_CANCEL" | "STOCKTAKE_ADJUST" | "REVERSAL";

export const ALWAYS_APPROVAL: WarehouseAction[] = ["PRICE_SYNC", "IMPORT"];

export interface Policy {
  canView: boolean;
  canApprove: boolean;
  canMoveStock: boolean;       // create receipts/transfers/adjustments/invoices (subject to approval)
  canEditPOs: boolean;         // POs, and creating suppliers / routes alongside them
  canEditMasterData: boolean;  // locations, units, surcharge rules, shelves, settings
  canManageRates: boolean;
  canSeeCosts: boolean;
  canEditProducts: boolean;    // create/edit product details (never price, stock or status)
  canManagePricing: boolean;   // pricing rules + price proposals — admin only
  canViewPricing: boolean;
  canImport: boolean;
  canManageOutlets: boolean;   // customers/outlets that stock invoices go to
  canDeleteRecords: boolean;   // delete master data and approve other people's delete requests
  canViewActivity: boolean;    // the activity log
  canViewReports: boolean;     // advanced reports
  canVerify: boolean;          // confirm a delivery / dispatch was checked (manager's verification — not the owner's authorization)
  canStocktake: boolean;       // run stocktake sessions and review counts
  canCount: boolean;           // enter counts in a stocktake they are assigned to
}

const NONE: Policy = {
  canView: false, canApprove: false, canMoveStock: false, canEditPOs: false, canEditMasterData: false, canManageRates: false, canSeeCosts: false,
  canEditProducts: false, canManagePricing: false, canViewPricing: false, canImport: false, canManageOutlets: false,
  canDeleteRecords: false, canViewActivity: false, canViewReports: false, canVerify: false, canStocktake: false, canCount: false,
};

export function policyFor(role: string): Policy {
  switch (role) {
    case "ADMIN":
      return { canView: true, canApprove: true, canMoveStock: true, canEditPOs: true, canEditMasterData: true, canManageRates: true, canSeeCosts: true, canEditProducts: true, canManagePricing: true, canViewPricing: true, canImport: true, canManageOutlets: true, canDeleteRecords: true, canViewActivity: true, canViewReports: true, canVerify: true, canStocktake: true, canCount: true };
    case "ACCOUNTANT":
      return { ...NONE, canView: true, canManageRates: true, canSeeCosts: true, canViewPricing: true, canViewReports: true };
    case "MANAGER":
      return { ...NONE, canView: true, canMoveStock: true, canEditPOs: true, canSeeCosts: true, canEditProducts: true, canImport: true, canDeleteRecords: true, canViewActivity: true, canViewReports: true, canVerify: true, canStocktake: true, canCount: true };
    case "STAFF":
    case "WAREHOUSE":
      return { ...NONE, canView: true, canMoveStock: true, canEditPOs: true, canEditProducts: true, canCount: true };
    default:
      return NONE;
  }
}

/** Admins and managers delete on their own authority; everyone else asks. */
export const deletesDirectly = (role: string): boolean => role === "ADMIN" || role === "MANAGER";

export const needsApproval = (role: string, action: WarehouseAction): boolean => {
  if (ALWAYS_APPROVAL.includes(action)) return true;
  if (action === "DELETE_RECORD") return !deletesDirectly(role);
  return role !== "ADMIN";
};

/** Who may decide a queued request: admins decide everything, managers decide deletions only. */
export const canApproveAction = (role: string, policy: Policy, action: string): boolean =>
  policy.canApprove || (action === "DELETE_RECORD" && deletesDirectly(role));
