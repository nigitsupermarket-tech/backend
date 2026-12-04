// First-expiry-first-out picking. Batches without an expiry date go last
// (oldest received first among them). Damaged/quarantined/empty batches are skipped.
export interface PickBatch { id: string; qty: number; expiryDate: Date | null; status: string; receivedAt: Date }

export function allocateFefo(batches: PickBatch[], need: number) {
  if (!(need >= 0)) throw new Error("Quantity must be zero or more");
  const ordered = batches
    .filter((b) => b.status === "ACTIVE" && b.qty > 0)
    .sort((a, b) => {
      const ea = a.expiryDate ? a.expiryDate.getTime() : Infinity;
      const eb = b.expiryDate ? b.expiryDate.getTime() : Infinity;
      return ea - eb || a.receivedAt.getTime() - b.receivedAt.getTime();
    });
  const picks: { batchId: string; qty: number }[] = [];
  let left = need;
  for (const b of ordered) {
    if (left <= 1e-9) break;
    const take = Math.min(b.qty, left);
    picks.push({ batchId: b.id, qty: take });
    left -= take;
  }
  return { picks, shortfall: left > 1e-9 ? left : 0 };
}
