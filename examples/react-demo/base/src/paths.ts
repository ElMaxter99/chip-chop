export const PATHS = {
  login: "/login",
  repairs: "/repairs",
  stats: "/stats",
} as const;

export const repairPath = (id: string): string => `${PATHS.repairs}/${id}`;
