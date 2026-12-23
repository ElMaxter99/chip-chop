export const PATHS = {
  login: "/login",
  repairs: "/repairs",
  stats: "/stats",
  customers: "/customers",
} as const;

export const repairPath = (id: string): string => `${PATHS.repairs}/${id}`;
