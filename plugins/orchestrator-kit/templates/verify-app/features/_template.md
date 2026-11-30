# Feature name

One paragraph: what the feature lets a user do, in the words the app uses on screen.

## Sub-features

- `feature-action`: one line for each behaviour a user can see.

## How to get to it (user's view)

- Every way a user reaches it: the menu item or button by its visible name, the URL, a keyboard shortcut, the API call.

## Driving it

Preconditions:

- What must be true before the first step: the app healthy on its port, the data this needs and how it got there.

- **Step name.** What the user does. The locator or request (`getByRole("button", { name: "Save" })`, `POST /api/items`). What to check afterwards, on screen and where it was stored.
- **Proof.** What to capture, and where (the guide's evidence folder).

## Gotchas

- Traps that waste or spoil a run: timing, focus, data it needs, what looks like a pass but isn't.
