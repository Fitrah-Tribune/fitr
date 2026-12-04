-- One-off update, 2 Dec 2026: the full text of three Edition 5 stories.
-- The first seed cut the Houthis and El Niño stories short and left the
-- Peace and Literature prizes out of the Nobel story, with a placeholder
-- note pointing to the printed paper. seed-content.sql now has the full
-- text, but it never overwrites rows that already exist, so run this once
-- in the SQL Editor. It replaces only the placeholder notes, so anything
-- an editor changed in these stories stays. Safe to run twice.

update public.fitr_records
   set data = jsonb_set(data, '{body}', to_jsonb($fitr$
<p>On October 10th 2026, the Zaidi sect-influenced paramilitary group of the Houthis from Yemen launched an attack considered as the deadliest attack on Saudi Arabia in more than a decade. Targeting Riyadh's King Khalid International Airport, the attack cost at least 12 lives and wounded more than 300 innocent people.</p>
<p>This attack adds to the series of uprising movements by the Houthis during the 2026 Iran war. The Houthis, long part of Iran's "Axis of Resistance", officially entered the war on the 28th of March 2026, rallying alongside Iran against its opponents: the U.S., Israel, its allies in the West, and Saudi Arabia. However, this is just the tip of the iceberg. Their history of rebellion against the West and the Sunni understanding of the Wahhabi dates way back, decades ago.</p>
<h3>Who are the Houthis?</h3>
<p>The Houthis aren't just some random rebels trying to mess with the government. All their actions, movements, and beliefs are based on one ideology: <b>Zaidiyyah</b>, a branch of the <b>Shi'a</b>, which Ahlus Sunnah regard as misguided. The Zaidiyyah take Zayd ibn Ali as their fifth imam, a man who led a famous armed rebellion against the Umayyad dynasty in 740 CE. His rebellion keeps fueling the spirit of rebellion among his followers until now.</p>
<p>Furthermore, the Houthis, just like other branches of the Shi'a, have shown hostility and dispute towards the sunnis, most clearly towards the Salafis of Dammaj in Sa'dah, whom they besieged and forced out in 2014. This is rooted in their belief that the leadership of the Muslim community should be in the hands of Prophet Muhammad (sallallahu 'alaihi wa sallam)'s descendants through 'Ali and Fatimah, from both Hasan's and Husayn's lines. Because of this belief, they hold that 'Ali was more deserving of leadership than Abu Bakar, Umar ibn Khattab, and Utsman ibn Affan, and that rising up against rulers outside this line is a duty, resulting in many rebellions throughout Islamic history.</p>
<h3>A Two Decade Bloodbath</h3>
<p>This fuel of rebellion and deep hatred towards western cultures and the Saudi-backed Sunni development in Yemen is what drives the Houthis in their 2-decade-long bloodbath, starting from rebellion against the Yemeni government in 2004, the takeover of the Yemeni Capital Sana’a on 2014, and the fight against Saudi's "Operation Decisive Storm", on March of 2015.</p>
<p>Peace treaties and agreements has been made with them throughout the years, such as The Stockholm Agreement (2018), and the UN-brokered truce (2022), but unfortunately, these agreements shattered after a short period of time due to mutual distrust on both sides.</p>
<h3>Timeline Of Events</h3>
<ul>
<li><b>2004:</b> Rebellions against Yemeni Goverment</li>
<li><b>Sept 2014:</b> Takeover of Sana’a, Yemen’s Capital by Houthis</li>
<li><b>Mar 2015:</b> Saudi-led “Operation Decisive Storm”</li>
<li><b>Dec 2018:</b> Stockholm Agreement</li>
<li><b>Apr 2022:</b> UN-brokered Truce</li>
<li><b>28 Mar 2026:</b> Houthis Enter Iran War</li>
<li><b>10 Oct 2026:</b> Riyadh Airport Strikes</li>
</ul>
<h3>What Should We Do?</h3>
<p>To put it simply; <b>The Most Important Thing We Can Do is Pray.</b> Pray for our brothers and sisters in Yemen and Saudi who got hit by the attacks, and pray for the Houthi Shi’a to get Hidayah.</p>
<p>We should not call out the countries leaders to criticize them, and we should also <b>Shield ourselves from Syubhats that can lead us to becoming like them.</b> Because if your Iman is too weak, then you fall into the misconceptions that have made them. May Allah subhanahu wa ta'ala end this conflict to create a more suitable future for next generations to come.</p>
<p><i>*Photo of the Attack on Riyadh’s King Khalid International Airport, on a Smartphone.</i></p>
<p><i>Source: Al Jazeera, PBS, TIME</i></p>
$fitr$::text)), updated_at = now()
 where coll = 'articles' and id = 'demo-ed5-houthis'
   and data->>'body' like '%[Placeholder: the full story is in Edition 5.]%';

update public.fitr_records
   set data = jsonb_set(data, '{body}', to_jsonb(replace(data->>'body', $fitr$<p><i>[Placeholder: Peace (Navi Pillay) and Literature (Anne Carson) are on page 11 of Edition 5.]</i></p>
$fitr$, $fitr$<h3>Peace, 9th of October: Navi Pillay</h3>
<p><i>"For her efforts to promote peace and international law."</i></p>
<p>The Nobel peace prize this year was awarded to a former United Nations Human Rights chief and International Criminal Court, Navi Pillay, who is also a jurist and a lawyer from South Africa. Pillay honored her lifetime of work in global justice and human rights. At wit, Pillay, as a judge and president of the International Criminal Tribunal For Rwanda, heleped to establish frameworks against genocide and humanity issues in Rwanda. Also her contribution to promote international peace solutions to the Israeli-Palestine conflict, from 2021 unto 2025, Pillay chaired a UN commision that investigated violations in Israel, saying that Israel committed genocidal acts in Gaza. Assuredly, Israeli prime minister Benjamin Netanyahu and President of the US Donald Trump strongly condemned Pillay’s statement. Pillay was accused of bias and blood false claims against Israel. While Israel’s foreign Ministry called the award a weaponisation of the prize.</p>
<h3>Literature, 8th of October: Anne Carson</h3>
<p><i>“for her bold and inventive oeuvre that, in playful dialogue with the classical tradition, has created new forms for contemporary literature”</i></p>
<p>Carson, a Canadian poet, essayist, and classicist, is known for blending poetry, essays, and fiction. She is widely considered one of the most innovative and fearless writers in contemporary literature, celebrated for dissolving the boundaries between poetry, scholarly essay, and fiction. Carson has published more than 20 books. Her most impactful publish, amongst them is the “Autobiography of Red”, Carson’s breakout masterpiece. A novel written in verses that reimagines an ancient Greek myth about a red-winged monster. She wrote the book as a uniquely heartbreaking novel. The book was written in 1998. She has accumulated almost every major literary honor in the world, with its peak receiving the 2026 noble prize literature. Her unique writing style, rather than just treating poetry as a rigid form, she treats poem like a physical object or a drawing. Carson focuses heavily on the theme of loss, grief, and the bittersweetness nature of desire.</p>
$fitr$))), updated_at = now()
 where coll = 'articles' and id = 'demo-ed5-nobel'
   and position($fitr$<p><i>[Placeholder: Peace (Navi Pillay) and Literature (Anne Carson) are on page 11 of Edition 5.]</i></p>
$fitr$ in data->>'body') > 0;

update public.fitr_records
   set data = jsonb_set(data, '{body}', to_jsonb(replace(data->>'body', $fitr$<p><i>[Placeholder: the full story is in Edition 5.]</i></p>
$fitr$, $fitr$<h3>Floods Across the World</h3>
<p>Recently a massive tragedy at the Nepal-Tibet border caused by an ice chunk rockfall to the Lhende Khola river. This tragedy triggered a flash flood that claimed hundreds of souls and thousands of others were reported missing (Euronews).</p>
<p>The United States of America is also imperiled and not free from the threat of the “Godzilla” flood. The US Has Started to brace for the upcoming most catastrophic winter. In California, the coastal flood warning that is usually never warned in September, now had been warned two times due to high waves that was caused by El Niño (theguardian.com).</p>
<h3>Closer to Home</h3>
<p>Forest fire and fires in the national park of Sembilang (Sumatera Selatan) have burnt more than 8.000 hectares of forest and the fire has started to get out of control even reaching the province of Jambi. Firefighters are having a hard time demolishing the fire through land because of the extreme atmosphere. And the weather modification technology becomes the only hope.</p>
<p>Latest research from the University of Gadjah Mada shows that the extreme heat temperature in Indonesia has become not just a climate issue but a pressure to local economy where UMKM earnings has shown a decline up to 14% due to reduced productivity in agro or under the sun.</p>
<blockquote>“Without Adaptation, droughts become hunger crises; storms become debt crises; and heatwaves become killers” — António Guterres, UN Secretary-General</blockquote>
<h3>The Debates</h3>
<p>In the sector of politics and science, world’s climate high ranking officials are having a deadlock. Members of the Intergovernmental Panel on Climate Change (IPCC) have not been on a consensus regarding the release date of the latest science report on climate change.</p>
<p>Latest report from UNEP states that the exceeding of the limit of global warming 1.5°C now is almost unavoidable. Global narration now has shifted from how to prevent global warming, to how we can shorten the duration of overshoot (temperature overheat) so that the earth could cool and return to it’s original temperature.</p>
<p>A portuguese politician and diplomat Antonio Guterees spoke on the 1.5°C limit target failure: “This summer’s scorching heat, raging wildfires and deadly floods area warning of what lies ahead. We must make the overshoot above 1.5°C degrees as small and short as possible. That demands an overshoot of ambition.”</p>
<p>Guterees also criticise about people’s dependence on fossil fuels and gave an image on realistic aftermath of the extreme climate change: “Without adaptation, droughts become hunger crises; storms become debt crises; and heatwaves become killers”. He also started a global movement named AI Environmental Transparency Initiative due to AI data centers uses massive energy and an overwhelmingly large amount of water (news.un.org).</p>
$fitr$))), updated_at = now()
 where coll = 'articles' and id = 'demo-ed5-el-nino'
   and position($fitr$<p><i>[Placeholder: the full story is in Edition 5.]</i></p>
$fitr$ in data->>'body') > 0;
