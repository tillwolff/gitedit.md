/**
 * Adversarial fidelity corpus (NFR-01, FR-EDIT-02): documents built to stress the source model — nested containers,
 * lazy continuation, loose/tight transitions, setext headings, definitions in odd places, all seven HTML block kinds,
 * ragged and escaped tables, emphasis edge cases, both hard-break forms, entities and escapes, fences in lists, tabs,
 * front matter variants, every math delimiter form, alerts, footnotes and raw dialect syntax. LF; the tests derive
 * CRLF, BOM, no-final-newline and mixed line-ending variants.
 */
export const NASTY: readonly string[] = [
  // 0. Lists in quotes in lists, lazy continuation everywhere.
  `> - item one
> continued lazily
>   - nested in quote
> > deeper quote
lazy line of the deeper quote

- > quote in item
  > second line
lazy after quote in item
- next item
    with an indented continuation

  > loose quote paragraph
`,
  // 1. Loose/tight transitions, mixed markers, blank-line items.
  `- tight a
- tight b

- now loose c
- d


- two blank lines before e

* star list
+ plus list
- dash list

1. one
1. one again
3. three

10) ten
11) eleven

-
  empty-first-line item
-

- [ ] task
- [x] done
- [X] upper done
- [ ]not a task
`,
  // 2. Setext headings, including multi-line and ones that look like rules or lists.
  `Multi line
setext heading
===

Another
---

Not a heading
- because this is a list

Heading with trailing spaces
=====

  Indented setext
  ---

***
---
___
- - -
* * *

Para
***
`,
  // 3. Reference links and definitions in odd places.
  `[foo]: /url "title"
[Foo Bar]:
  <https://example.com/with space>
  'single quoted title'

- [in list]: /list-def
- item using [in list] and [foo][] and [FOO]

> [quoted]: /q
> uses [quoted] and [Foo bar]

Paragraph [foo] [bar]
[bar]: /not-a-definition-because-it-interrupts

[unused]: </angle> (paren title)
[^note]: footnote in the middle

Text with ![img][foo] and [collapsed][] and [shortcut].

[collapsed]: /c
[shortcut]: /s
`,
  // 4. HTML blocks of all seven kinds.
  `<script type="text/javascript">
// kind 1
document.getElementById("demo").innerHTML = "Hello";
</script>
okay

<pre>
  kind 1 pre with *no* emphasis

</pre>

<!-- kind 2 comment
spanning lines

-->

<?php echo "kind 3"; ?>

<!DOCTYPE html>

<![CDATA[
kind 5 function matchwo(a,b) { if (a < b && a < 0) then { return 1; } }
]]>

<div class="kind-6">
*not emphasised*

</div>

<table><tr><td>
**kind 6 table**
</td></tr></table>

<custom-element attr="kind 7">
text right after
</custom-element>

<a href="foo">
*kind 7 a*
</a>

Paragraph with <span>inline *html*</span> and <!-- inline comment --> end.
`,
  // 5. Tables: escaped pipes, alignment rows, ragged widths, empty cells, inline code with pipes.
  `| a \\| b | \`c | d\` | e |
|:--|:-:|--:|
| 1 | 2 |
| x | y | z | extra |
|   |   |   |
| **b** | _i_ | [l](u) |

Header | Second
--- | ---
no | leading pipes
  | empty first

|single|
|-|
|row|

| trailing ws |
| ---: |
| r |
`,
  // 6. Emphasis edge cases.
  `***strong emph*** and ___also___ and **_mixed_** and _**mixed**_
foo_bar_baz snake_case_word and foo*bar*baz intra*word*
*em with **strong** inside* and **strong with *em* inside**
**unclosed and *also unclosed
__a__b and a**b**c and *(*paren*)*
~~strike~~ and ~single~ and ~~~triple~~~
* not a list item because * space
_ _ _
`,
  // 7. Hard breaks: two spaces, backslash, many spaces, at the end of a paragraph, in a list, in a quote.
  `two spaces
backslash\\
many spaces
tab after\t
end of paragraph

- in item
  next\\
  last

> quote
> next\\
> last

# heading with trailing backslash\\
`,
  // 8. Entities and escapes.
  `&amp; &copy; &#35; &#x1F600; &nbsp; &notanentity; &#0; &#xD800;
\\* \\_ \\# \\[ \\] \\( \\) \\! \\< \\> \\\` \\\\ \\| \\~ \\- \\+ \\. \\: \\{ \\}
\\a not an escape, \\
1\\. not a list
\\# not a heading
\\> not a quote
&lt;div&gt; not html
[link with \\] bracket](/u\\)rl "ti\\"tle")
\`code with \\ backslash\`
`,
  // 9. Code fences inside lists with indentation, tabs, indented code.
  `1. item

   \`\`\`js
   const a = 1;
     indented more
   \`\`\`

2. item with tab
\t\`\`\`
\tin tab fence
\t\`\`\`

- item
      indented code inside item?

- \`\`\`
  fence directly on marker line
  \`\`\`

    indented code block
\tline with tab

~~~~ longer fence
~~~
still inside
~~~~

\`\`\`\`
\`\`\`
nested fence text
\`\`\`
\`\`\`\`
`,
  // 10. Tabs everywhere.
  `-\tone with tab
-\ttwo
\t-\tnested with tabs

>\tquote with tab
\t>\tindented quote with tab

#\tHeading with tab
a\tb\tc

*\t*\t*
`,
  // 11. Front matter, YAML with tricky content.
  `---
title: "Quotes: and colons"
list:
  - a
  - b
multi: |
  line one
  ---
  line three
---

# Body
`,
  // 12. Front matter with no body, and TOML-looking.
  `---
title: only front matter
---
`,
  // 13. A document that starts with a rule and no closing fence (not front matter).
  `---
not front matter

- list after failed front matter
> quote after failed front matter
`,
  // 14. Math in all delimiter forms.
  `Inline $a+b$, double $$c+d$$, backtick $\`e^f\`$, escaped \\$5 and $ not math $.
Price $5 and $6 is not math; x$y$z neither.

$$
\\begin{aligned}
a &= b \\\\
c &= d
\\end{aligned}
$$

$$single line display$$

\`\`\`math
\\sqrt{2}
\`\`\`

- $$
  in list
  $$
> $$
> in quote
> $$
`,
  // 15. Alerts.
  `> [!NOTE]
> A note.

> [!tip]
> Lower case tip.

> [!WARNING]
> Multi
>
> paragraph warning.

> [!CAUTION]

> [!IMPORTANT] trailing text
> body

> [!NOTE]
lazy alert line

> > [!NOTE]
> > nested alert is a quote
`,
  // 16. Footnotes.
  `Text[^1] and[^long-label] and [^missing] and[^1] again.

[^1]: Simple.
[^long-label]: First paragraph.

    Second paragraph, indented.

    \`\`\`
    code in footnote
    \`\`\`

- item with note[^in]

[^in]: > quote in footnote
`,
  // 17. Raw dialect syntax.
  `:::note Title
Docusaurus *admonition*
:::

:::tip[Nested]
::::details
inner
::::
:::

!!! warning "MkDocs"
    Indented body.

??? info "Collapsible"
    Body.

{{< hint info >}}
**Hugo** shortcode
{{< /hint >}}

{{% notice %}}percent shortcode{{% /notice %}}

{% raw %}
{{ liquid }} *raw*
{% endraw %}

{% include file.html param="x" %}

Inline {{< ref "page.md" >}} and {% link a.md %} and [[Wiki Link]] and [[wiki|alias]].

<!-- comment -->

:::: {.callout}
pandoc style
::::
`,
  // 18. Containers nested deeply with mixed indentation and interrupted lists.
  `1. one
   - two
     > three
     > - four
     >   1. five
     >
     >      five para
     six lazy?
   - seven

8. eight
   1. nine
      - ten

        ten para

      - eleven
`,
  // 19. HTML inline and autolinks.
  `<https://a.b/c?d=e&f> <mailto:x@y.z> x@y.z www.example.com/path?q=1. https://bare.example.com/a_(b)
<span title="a > b">x</span> <img src="a.png" alt="x"> <br/> </closing>
<notatag <a href="x
y">multi-line tag</a>
`,
  // 20. Links and images edge cases.
  `[link](</with spaces> "t") [link](url 'single') [link](url (paren)) [link]() [](empty)
![alt *with* emph](i.png "T") [![nested image](i.png)](u) [link [nested] brackets](u)
[a](b)(c) [x] [y][] [z][w]
[ref with title][foo]

[foo]: <> "empty dest"
[w]: /w
`,
  // 21. Blank lines with spaces, trailing whitespace, whitespace-only lines inside containers.
  `para one

para two after whitespace-only line

- item

  item para after spaces line
\t
> quote
>
> after spaces in quote
`,
  // 22. No final newline and trailing blank lines (variants cover CRLF etc.).
  `last line without newline`,
  `ends with blank lines\n\n\n`,
  // 24. Headings: ATX closers, empty, escaped, levels.
  `#
# #
## closing ##
### closing with spaces ###
#### #hash in text
##### escaped closer \\#
###### six
####### seven is a paragraph
#5 not a heading
`,
  // 25. Indented code after paragraph, in lists, interrupt rules.
  `paragraph
    not code (lazy)

    code after blank

- item

      code in item
`,
  // 26. Details groups.
  `<details>
<summary>Summary with *em*</summary>

- list in details

\`\`\`
code in details
\`\`\`

<details>
<summary>nested</summary>

inner

</details>

</details>

<details open>

no summary

</details>
`,
  // 27. Mermaid and other info strings.
  `\`\`\`mermaid
graph TD
  A-->B
\`\`\`

\`\`\`   js   title="spaces"
x
\`\`\`

\`\`\`
\`\`\`

~~~
unclosed fence at end
`,
  // 28. Unicode: CJK, emoji, combining, RTL, zero-width.
  `# 見出し 🎉

日本語の段落、*強調*と**太字**。 👩‍👩‍👧‍👦 family. é combining. ​ zero width.
العربية *مائل* نص.

| 列 | 🎉 |
|---|---|
| 値 | ✓ |
`,
  // 29. Mixed blocks without blank lines between them.
  `# h
para
> quote
- list
\`\`\`
code
\`\`\`
| t |
|---|
<div>html</div>
***
para again
`,
];
