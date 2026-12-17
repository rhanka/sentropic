export const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export const productClusterId = (raw: string | undefined): string | null => {
  const id = raw?.trim();
  return id && UUID_V4.test(id) ? id : null;
};
