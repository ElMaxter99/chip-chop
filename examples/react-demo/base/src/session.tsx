import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { http } from "@/api/http";

interface Session { name: string }
interface SessionState { session: Session | null; loading: boolean; signIn(email: string, password: string): Promise<void>; signOut(): Promise<void> }

const SessionContext = createContext<SessionState | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    http.get<Session>("/session").then(setSession, () => setSession(null)).finally(() => setLoading(false));
  }, []);

  const signIn = useCallback(async (email: string, password: string) => setSession(await http.post<Session>("/session", { email, password })), []);
  const signOut = useCallback(async () => {
    await http.delete("/session");
    setSession(null);
  }, []);
  const value = useMemo(() => ({ session, loading, signIn, signOut }), [session, loading, signIn, signOut]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionState {
  const state = useContext(SessionContext);
  if (!state) throw new Error("useSession needs a SessionProvider");
  return state;
}
