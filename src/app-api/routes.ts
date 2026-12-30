import { Hono } from "hono";
import { expireReservationsBeforeSideEffects } from "../reservations/expiration-sweep";
import type { AppApiGroup } from "../runtime-config";
import type { AppEnvironment } from "../routes/types";
import { authenticateDevice, type AppContext, type AppRequest } from "./auth";
import { cancelHold, createHold, reviseHold } from "./blocks";
import { GROUP_OF, readBookingDetail, readCustomer, searchCustomers } from "./bookings";
import { cancelClosure, createClosure } from "./closures";
import { editCustomer, registerCustomer, withdrawCustomer } from "./customers";
import { readDesk } from "./desk";
import { pairDevice, updateDevice } from "./devices";
import { bookingHistory, customerHistory, searchBookings } from "./find";
import { readHours, setHours } from "./hours";
import { bookPlan } from "./plans";
import { createSeries, previewSeries } from "./series";
import { readMonthStats } from "./stats";
import { receiveFee, recordAttendance, searchFees, undoReceipt, writeVisitNote } from "./visits";
import { approveBooking, cancelBooking, createBooking, moveBooking, readSent, rejectBooking, reviseBooking, transferBooking, previewTransfer } from "./writes";

// The operators' app gets its own short list of routes instead of the admin API's: a phone that is lost can do
// what is written here and nothing else.
export const appApiRoutes = new Hono<AppEnvironment>();

const signed = (group: AppApiGroup, handle: (request: AppRequest) => Promise<Response>) => async (c: AppContext) => {
  const auth = await authenticateDevice(c, group);
  if (!auth.ok) return auth.response;
  // As before every read and write of the admin API, but only once the caller is known.
  await expireReservationsBeforeSideEffects(auth.request.db);
  return handle(auth.request);
};

appApiRoutes.post("/pair", pairDevice);
appApiRoutes.put("/device", signed("read", updateDevice));
appApiRoutes.get("/desk", signed("read", readDesk));
appApiRoutes.get("/bookings/:id", signed("read", readBookingDetail));
appApiRoutes.post("/customers/search", signed("read", searchCustomers));
appApiRoutes.get("/customers/:id", signed("read", readCustomer));
appApiRoutes.get("/sent/:operation/:key", signed("read", readSent));
appApiRoutes.post("/bookings/search", signed("find", searchBookings));
appApiRoutes.post("/bookings/:id/history", signed("find", bookingHistory));
appApiRoutes.post("/customers/:id/history", signed("find", customerHistory));
appApiRoutes.post("/customers", signed("register", registerCustomer));
appApiRoutes.post("/customers/:id/edit", signed("profile", editCustomer));
appApiRoutes.post("/customers/:id/withdraw", signed("profile", withdrawCustomer));
appApiRoutes.post("/series/preview", signed("series", previewSeries));
appApiRoutes.post("/series", signed("series", createSeries));
appApiRoutes.post("/bookings", signed("answer", createBooking));
appApiRoutes.post("/bookings/:id/approve", signed(GROUP_OF.approve, approveBooking));
appApiRoutes.post("/bookings/:id/reject", signed(GROUP_OF.reject, rejectBooking));
appApiRoutes.post("/bookings/:id/move", signed(GROUP_OF.move, moveBooking));
appApiRoutes.post("/bookings/:id/revise", signed(GROUP_OF.revise, reviseBooking));
appApiRoutes.post("/bookings/:id/transfer-preview", signed(GROUP_OF.transfer, previewTransfer));
appApiRoutes.post("/bookings/:id/transfer", signed(GROUP_OF.transfer, transferBooking));
appApiRoutes.post("/bookings/:id/cancel", signed(GROUP_OF.cancel, cancelBooking));
appApiRoutes.post("/blocks", signed("hold", createHold));
appApiRoutes.post("/blocks/:id/revise", signed("edit", reviseHold));
appApiRoutes.post("/blocks/:id/cancel", signed("hold", cancelHold));
appApiRoutes.post("/blocks/:id/book", signed("adopt", bookPlan));
appApiRoutes.post("/stores/:id/hours/read", signed("hours", readHours));
appApiRoutes.post("/stores/:id/hours", signed("hours", setHours));
appApiRoutes.post("/stats/month", signed("stats", readMonthStats));
appApiRoutes.post("/closures", signed("closure", createClosure));
appApiRoutes.post("/closures/:id/cancel", signed("closure", cancelClosure));
appApiRoutes.post("/bookings/:id/attendance", signed("visit", recordAttendance));
appApiRoutes.post("/bookings/:id/visit-note", signed("visit", writeVisitNote));
appApiRoutes.post("/fees/search", signed("visit", searchFees));
appApiRoutes.post("/bookings/:id/receive", signed("visit", receiveFee));
appApiRoutes.post("/bookings/:id/undo-receipt", signed("visit", undoReceipt));
