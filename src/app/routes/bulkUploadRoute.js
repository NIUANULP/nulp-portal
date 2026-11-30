const proxyUtils = require("../proxy/proxyUtils.js");
const upload = require("../helpers/uploadHelper");
const bodyParser = require("body-parser");
const {uploadCSVFile, bulkCreateQuestions} = require("../helpers/bulkUploadHelper.js")

module.exports = function (app) {
    app.post(
        "/upload/questions/csv-upload",
        proxyUtils.verifyToken(),
        upload.single("file"),
        uploadCSVFile
    );

    app.post(
        "/upload/questions/bulk-create",
        bodyParser.json({ limit: "10mb" }),
        proxyUtils.verifyToken(),
        bulkCreateQuestions
    );

};