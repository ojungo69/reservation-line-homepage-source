import { createContext } from "react";

export type AdminRole = "staff" | "owner" | "system_admin";

export type AuthUser = {
  email: string;
  role: AdminRole;
  staffMemberId: string | null;
  storeId: string | null;
};

/** The signed-in principal as one value: it changes with the login, the role or the store it is fixed to. */
export const loginScope = (user: AuthUser) => JSON.stringify([user.email, user.role, user.staffMemberId, user.storeId]);

export type AuthContextValue = {
  user: AuthUser;
  isPrivileged: boolean;
  /**
   * VAPID public key for admin Web Push, or "" when push is not configured for
   * this environment. Not part of AuthUser: it describes the deployment, not
   * the signed-in person.
   */
  vapidPublicKey: string;
  /**
   * The server allows the redesigned calendar (specs/008) in this deployment.
   * Like vapidPublicKey it describes the deployment; absent means off.
   */
  calendarV2?: boolean;
  /**
   * The server allows drag/resize/range-select direct manipulation on the V2 calendar
   * (specs/008 T020). Like calendarV2 it describes the deployment; absent means off.
   */
  calendarV2DirectManipulation?: boolean;
  /** The server allows changing a reservation's menus (specs/011). Describes the deployment; absent means off. */
  menuChange?: boolean;
};

export const AuthContext = createContext<AuthContextValue | null>(null);
