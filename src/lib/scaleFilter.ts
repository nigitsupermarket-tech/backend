// Admin product list: "on the scale machine" filter.
//
// A product is linked to the physical (CECON / Dahua) scale when it carries
// the scale's ware code — Product.scaleWareCode in schema.prisma. An unlinked
// product can have that field null, missing, or an empty string, so all three
// count as "not on the scale".
//
// Returns Prisma `where.AND` entries, or [] when no scale filter is wanted
// (anything other than "true" / "false"). The caller appends them to AND so
// they never clobber the search / barcode `where.OR`.
export function scaleLinkedClauses(value: unknown): any[] {
  if (value === "true") {
    return [{ scaleWareCode: { not: null } }, { scaleWareCode: { not: "" } }];
  }
  if (value === "false") {
    return [{ OR: [{ scaleWareCode: null }, { scaleWareCode: "" }] }];
  }
  return [];
}
