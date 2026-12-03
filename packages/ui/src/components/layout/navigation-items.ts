import { Info } from "lucide-react";

export const informationNodesNavItem = {
  id: "information-nodes" as const,
  href: "/dashboard/information-nodes",
  label: "信息节点",
  icon: Info,
};

export function isNavigationPathActive(pathname: string, href: string): boolean {
  return pathname === href || (href !== "/" && pathname.startsWith(`${href}/`));
}

export function activeNavigationHref(pathname: string, items: readonly { href: string }[]): string | undefined {
  let active: string | undefined;
  for (const { href } of items) {
    if (isNavigationPathActive(pathname, href) && (!active || href.length > active.length)) active = href;
  }
  return active;
}
