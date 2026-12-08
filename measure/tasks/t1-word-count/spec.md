# Bug: tally miscounts words

`tally` gives the wrong word count when words are not separated by exactly one space.

Steps:

```
printf 'one  two\nthree\tfour\n' > sample.txt
node src/cli.js sample.txt
```

Expected: `2	4	20	sample.txt` (2 lines, 4 words, 20 characters).
Actual: the word count is wrong (two spaces count as an extra word, and words on different lines
or separated by a tab count as one).

A word is a run of characters that are not whitespace (spaces, tabs, newlines, carriage returns),
as the README says. Fix the bug without changing anything else `tally` does, and add a test that
would have caught it.
