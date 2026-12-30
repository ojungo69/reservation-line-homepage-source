import { Hono } from "hono";
import { expireReservationsBeforeSideEffects } from "../reservations/expiration-sweep";
import type { AppApiGroup } from "../runtime-config";
import type { AppEnvironment } from "../routes/types";
import { authenticateDevice, type AppContext, type AppRequest } from "./auth";
import { cancelHold, createHold, reviseHold } from "./blocks";
import { GROUP_OF, readBookingDetail, readCustomer, searchCustomers } from "./bookings";
import { editCustomer, registerCustomer, withdrawCustomer } from "./customers";
import { readDesk } from "./desk";
import { pairDevice, updateDevice } from "./devices";
import { bookPlan } from "./plans";
import { approveBooking, cancelBooking, createBooking, moveBooking, readSent, rejectBooking, reviseBooking } from "./writes";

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
appApiRoutes.post("/customers", signed("register", registerCustomer));
appApiRoutes.post("/customers/:id/edit", signed("profile", editCustomer));
appApiRoutes.post("/customers/:id/withdraw", signed("profile", withdrawCustomer));
appApiRoutes.post("/bookings", signed("answer", createBooking));
appApiRoutes.post("/bookings/:id/approve", signed(GROUP_OF.approve, approveBooking));
appApiRoutes.post("/bookings/:id/reject", signed(GROUP_OF.reject, rejectBooking));
appApiRoutes.post("/bookings/:id/move", signed(GROUP_OF.move, moveBooking));
appApiRoutes.post("/bookings/:id/revise", signed(GROUP_OF.revise, reviseBooking));
appApiRoutes.post("/bookings/:id/cancel", signed(GROUP_OF.cancel, cancelBooking));
appApiRoutes.post("/blocks", signed("hold", createHold));
appApiRoutes.post("/blocks/:id/revise", signed("edit", reviseHold));
appApiRoutes.post("/blocks/:id/cancel", signed("hold", cancelHold));
appApiRoutes.post("/blocks/:id/book", signed("adopt", bookPlan));
