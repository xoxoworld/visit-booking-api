export type BookingRow = {
  id: number;
  slot_id: number;
  customer_name: string;
  phone: string;
  address: string;
  memo: string | null;
  status: "confirmed" | "cancelled";
  idempotency_key: string | null;
  request_hash: string | null;
  created_at: Date;
  cancelled_at: Date | null;
};

/** API shape: never exposes the idempotency key or request hash. */
export const toBooking = (r: BookingRow) => ({
  id: r.id,
  slotId: r.slot_id,
  customerName: r.customer_name,
  phone: r.phone,
  address: r.address,
  memo: r.memo,
  status: r.status,
  createdAt: new Date(r.created_at).toISOString(),
  cancelledAt: r.cancelled_at ? new Date(r.cancelled_at).toISOString() : null,
});
