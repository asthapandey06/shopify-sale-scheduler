/** True for /app/sales/<id>: the only address where "Sale not found" is the right message. */
export function isSalePath(pathname: string): boolean {
  return /^\/app\/sales\/(?!new\/?$)[^/]+\/?$/.test(pathname);
}

export function notFoundCopy(pathname: string): { title: string; message: string } {
  return isSalePath(pathname)
    ? { title: "Sale not found", message: "This sale doesn't exist or was deleted." }
    : { title: "Page not found", message: "This page doesn't exist. Use the menu to go back to your sales." };
}
