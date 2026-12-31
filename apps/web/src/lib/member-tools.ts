import { createContext, useContext } from "react";

// A panel belongs to the private chat that opened it, including its nested
// file browser, recording controls and routine history.
export const MemberToolGrant = createContext<string | undefined>(undefined);

export function useMemberToolGrant() {
  return useContext(MemberToolGrant);
}
