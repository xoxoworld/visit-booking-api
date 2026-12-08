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

export type AdminBookingRow = BookingRow & {
  source: "public" | "seed";
  cancelled_by: string | null;
  starts_at: Date;
  ends_at: Date;
};

/** Admin shape: the public booking plus provenance, who cancelled it, and its slot times. */
export const toAdminBooking = (r: AdminBookingRow) => ({
  ...toBooking(r),
  source: r.source,
  startsAt: new Date(r.starts_at).toISOString(),
  endsAt: new Date(r.ends_at).toISOString(),
  cancelledBy: r.cancelled_by,
});
