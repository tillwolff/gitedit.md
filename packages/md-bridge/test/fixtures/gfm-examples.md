| foo | bar |
| --- | --- |
| baz | bim |
~~~~~ example ~~~~~
| abc | defghi |
:-: | -----------:
bar | baz
~~~~~ example ~~~~~
| f\|oo  |
| ------ |
| b `\|` az |
| b **\|** im |
~~~~~ example ~~~~~
| abc | def |
| --- | --- |
| bar | baz |
> bar
~~~~~ example ~~~~~
| abc | def |
| --- | --- |
| bar | baz |
bar

bar
~~~~~ example ~~~~~
| abc | def |
| --- |
| bar |
~~~~~ example ~~~~~
| abc | def |
| --- | --- |
| bar |
| bar | baz | boo |
~~~~~ example ~~~~~
| abc | def |
| --- | --- |
~~~~~ example ~~~~~
- [ ] foo
- [x] bar
~~~~~ example ~~~~~
- [x] foo
  - [ ] bar
  - [x] baz
- [ ] bim
~~~~~ example ~~~~~
~~Hi~~ Hello, ~there~ world!
~~~~~ example ~~~~~
This ~~has a

new paragraph~~.
~~~~~ example ~~~~~
This will ~~~not~~~ strike.
~~~~~ example ~~~~~
www.commonmark.org
~~~~~ example ~~~~~
Visit www.commonmark.org/help for more information.
~~~~~ example ~~~~~
Visit www.commonmark.org.

Visit www.commonmark.org/a.b.
~~~~~ example ~~~~~
www.google.com/search?q=Markup+(business)

www.google.com/search?q=Markup+(business)))

(www.google.com/search?q=Markup+(business))

(www.google.com/search?q=Markup+(business)
~~~~~ example ~~~~~
www.google.com/search?q=(business))+ok
~~~~~ example ~~~~~
www.google.com/search?q=commonmark&hl=en

www.google.com/search?q=commonmark&hl;
~~~~~ example ~~~~~
www.commonmark.org/he<lp
~~~~~ example ~~~~~
http://commonmark.org

(Visit https://encrypted.google.com/search?q=Markup+(business))
~~~~~ example ~~~~~
foo@bar.baz
~~~~~ example ~~~~~
hello@mail+xyz.example isn't valid, but hello+xyz@mail.example is.
~~~~~ example ~~~~~
a.b-c_d@a.b

a.b-c_d@a.b.

a.b-c_d@a.b-

a.b-c_d@a.b_
~~~~~ example ~~~~~
mailto:foo@bar.baz

mailto:a.b-c_d@a.b

mailto:a.b-c_d@a.b.

mailto:a.b-c_d@a.b/

mailto:a.b-c_d@a.b-

mailto:a.b-c_d@a.b_

xmpp:foo@bar.baz

xmpp:foo@bar.baz.
~~~~~ example ~~~~~
xmpp:foo@bar.baz/txt

xmpp:foo@bar.baz/txt@bin

xmpp:foo@bar.baz/txt@bin.com
~~~~~ example ~~~~~
<strong> <title> <style> <em>

<blockquote>
  <xmp> is disallowed.  <XMP> is also disallowed.
</blockquote>
~~~~~ example ~~~~~
Here is a simple footnote[^1].

A footnote can also have multiple lines[^2].

[^1]: My reference.
[^2]: To add line breaks within a footnote, prefix new lines with 2 spaces.
  This is a second line.
~~~~~ example ~~~~~
Here's a footnote[^note] and another[^Other].

[^note]:
    Indented footnote body.

    With a second paragraph.

[^Other]: Short.
~~~~~ example ~~~~~
> [!NOTE]
> Useful information that users should know, even when skimming content.

> [!TIP]
> Helpful advice for doing things better or more easily.

> [!IMPORTANT]
> Key information users need to know to achieve their goal.

> [!WARNING]
> Urgent info that needs immediate user attention to avoid problems.

> [!CAUTION]
> Advises about risks or negative outcomes of certain actions.
~~~~~ example ~~~~~
> [!note]
> lower case marker

> [!NOTE] same line is a quote

> [!NOTE]
~~~~~ example ~~~~~
This sentence uses `$` delimiters to show math inline: $\sqrt{3x-1}+(1+x)^2$

**The Cauchy-Schwarz Inequality**
$$\left( \sum_{k=1}^n a_k b_k \right)^2 \leq \left( \sum_{k=1}^n a_k^2 \right) \left( \sum_{k=1}^n b_k^2 \right)$$
~~~~~ example ~~~~~
This sentence uses $\` and \`$ delimiters to show math inline: $`\sqrt{3x-1}+(1+x)^2`$
~~~~~ example ~~~~~
**The Cauchy-Schwarz Inequality**

```math
\left( \sum_{k=1}^n a_k b_k \right)^2 \leq \left( \sum_{k=1}^n a_k^2 \right) \left( \sum_{k=1}^n b_k^2 \right)
```
~~~~~ example ~~~~~
$$
\begin{aligned}
x &= 1 \\
y &= 2
\end{aligned}
$$
~~~~~ example ~~~~~
```mermaid
graph TD;
    A-->B;
    A-->C;
```
~~~~~ example ~~~~~
<details>
<summary>Click to expand</summary>

Hidden *content* with a list:

- one
- two

</details>
~~~~~ example ~~~~~
<details open>
<summary>Nested</summary>

<details>
<summary>Inner</summary>

Deep text.

</details>

</details>
~~~~~ example ~~~~~
:::note Title
Docusaurus admonition with **bold**.
:::

!!! tip "MkDocs"
    Indented admonition body.

{{< hint info >}}Hugo shortcode{{< /hint >}} and [[Wiki Link]] and {% liquid %}

<!-- a comment that must survive -->
~~~~~ example ~~~~~
Term with :emoji: shortcode :tada: and a <kbd>Ctrl</kbd>+<kbd>C</kbd> key.

<img src="pic.png" width="200" alt="A picture">

<picture>
  <source srcset="dark.png" media="(prefers-color-scheme: dark)">
  <img src="light.png">
</picture>
~~~~~ example ~~~~~
* Mixed `*` bullets
+ and plus
- and minus

1. one
1. one again
1. and again

10. ten
11. eleven
~~~~~ example ~~~~~
Hard break with backslash\
next line, and with spaces  
next line.

Line with trailing spaces   
~~~~~ example ~~~~~
[ref link][Ref] and [collapsed][] and [shortcut] and ![img ref][ref].

[ref]: https://example.com/ref "Ref Title"
[collapsed]: <https://example.com/a b>
[shortcut]: /path 'single'
