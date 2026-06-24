import { redirect } from 'react-router';

import type { Route } from './+types/signin';

export async function loader({ request }: Route.LoaderArgs) {
  const url = new URL(request.url);
  const target = `/login${url.search}${url.hash}`;

  throw redirect(target);
}

export default function Signin() {
  return null;
}
