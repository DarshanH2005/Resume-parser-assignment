import './globals.css';

export const metadata = {
  title: 'Resume parser | Skillscapital',
  description: 'Upload a resume and review its extracted details.',
};

export default function RootLayout({ children }) {
  return <html lang="en"><body>{children}</body></html>;
}
