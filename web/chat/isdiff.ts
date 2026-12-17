/** Output that is a unified diff (git diff, git show, diff -u). */
export const isDiff = (s: string) => /^(diff --git |@@ -\d|--- a\/|\+\+\+ b\/)/m.test(s);
