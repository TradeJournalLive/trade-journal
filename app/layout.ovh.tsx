import "./globals.css";

export const metadata = {
  title: "Trade Journal | OVH paper preview",
  robots: { index: false, follow: false },
  referrer: "no-referrer",
};

export default function PreviewLayout({children}: {children: React.ReactNode}) {
  return <html lang="en"><body>{children}</body></html>;
}
