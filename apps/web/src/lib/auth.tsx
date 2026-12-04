"use client";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { request, tokens } from "./api";

export type Role = "ADMIN" | "PROCUREMENT_OFFICER" | "SUPPLIER" | "WAREHOUSE_OPERATOR" | "PRODUCTION_PLANNER" | "QUALITY_INSPECTOR" | "FINANCE_OFFICER";

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  supplierId: string | null;
  approvalLimit: number;
  warehouseIds: string[] | null;
  permissions: string[];
}

interface AuthState {
  user: User | null;
  loading: boolean;
  login(email: string, password: string): Promise<User>;
  logout(): Promise<void>;
  can(perm: string): boolean;
}

const Ctx = createContext<AuthState | null>(null);

export const ROLE_LABEL: Record<Role, string> = {
  ADMIN: "Administrator",
  PROCUREMENT_OFFICER: "Procurement officer",
  SUPPLIER: "Supplier",
  WAREHOUSE_OPERATOR: "Warehouse operator",
  PRODUCTION_PLANNER: "Production planner",
  QUALITY_INSPECTOR: "Quality inspector",
  FINANCE_OFFICER: "Finance officer",
};

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    tokens.onAuthLost(() => setUser(null));
    // Restore session from the refresh token (page reload).
    if (!tokens.refreshToken()) {
      setLoading(false);
      return;
    }
    request<{ data: User }>("/auth/me")
      .then((r) => setUser(r.data))
      .catch(() => tokens.clear())
      .finally(() => setLoading(false));
  }, []);

  const login = useCallback(async (email: string, password: string) => {
    const r = await request<{ data: { accessToken: string; refreshToken: string; user: User } }>("/auth/login", { method: "POST", body: { email, password } });
    tokens.set(r.data.accessToken, r.data.refreshToken);
    setUser(r.data.user);
    return r.data.user;
  }, []);

  const logout = useCallback(async () => {
    const rt = tokens.refreshToken();
    if (rt) await request("/auth/logout", { method: "POST", body: { refreshToken: rt } }).catch(() => undefined);
    tokens.clear();
    setUser(null);
  }, []);

  const can = useCallback((perm: string) => !!user?.permissions.includes(perm), [user]);

  return <Ctx.Provider value={{ user, loading, login, logout, can }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useAuth outside AuthProvider");
  return c;
}
