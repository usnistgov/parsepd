const fs = require("fs");
const schema = require("./openepd_generation_schema.json");
const epdText = fs.readFileSync("./sample_epd.txt", "utf8"); // your raw EPD text, unescaped

const body = {
	model: "Llama-4-Maverick-17B-128E-Instruct-FP8",
	messages: [{ role: "user", content: epdText }],
	response_format: { type: "json_schema", json_schema: { name: "openepd", schema } },
};
fs.writeFileSync("body.json", JSON.stringify(body));
console.log("wrote body.json");
