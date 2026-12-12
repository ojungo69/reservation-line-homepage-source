import { createContext, useContext, useEffect, useEffectEvent, type ReactNode } from "react";
import { useAuth } from "@/hooks/use-auth";
import { useReservationMenuChange } from "@/hooks/use-reservation-menu-change";
import { loginScope } from "@/providers/auth-context";

const ReservationMenuChangeContext = createContext<ReturnType<typeof useReservationMenuChange>>(undefined);

export function ReservationMenuChangeProvider({ children }: Readonly<{ children: ReactNode }>) {
  const { user, menuChange } = useAuth();
  const value = useReservationMenuChange({ scope: loginScope(user), enabled: menuChange === true });
  return <ReservationMenuChangeContext.Provider value={value}>{children}</ReservationMenuChangeContext.Provider>;
}

export function usePageReservationMenuChange() {
  const value = useContext(ReservationMenuChangeContext);
  const leavePage = useEffectEvent(() => {
    value?.change.cancel();
    value?.change.dismiss();
  });
  useEffect(() => () => leavePage(), []);
  return value;
}
