const csv = require("csv-parser");
const { Readable } = require("stream");
const axios = require("axios");
const envHelper = require("./environmentVariablesHelper.js");
const BATCH_SIZE = 10, MAX_SIZE = 100;


exports.uploadCSVFile = (req, res) => {
    if (!req.file) {
        return res.status(400).json({
            message: "Please upload a CSV file"
        });
    }

    const rows = [];
    let headerErrors = [];

    // Map user-provided headers to the expected column names.
    const headerLookup = REQUIRED_HEADERS.reduce((lookup, header) => {
        lookup[header.toLowerCase()] = header;
        return lookup;
    }, {});

    const parser = csv({
        mapHeaders: ({ header }) => {
            const normalized = (header || '')
                .trim()
                .replace(/^\uFEFF/, '');

            return headerLookup[normalized.toLowerCase()] || normalized;
        }
    });

    parser.on("headers", headers => {
        headerErrors = validateCSVHeaders(headers);
    });

    parser.on("data", row => {
        rows.push(row);
    });

    parser.on("end", () => {

        // Stop before validating any question rows.
        if (headerErrors.length > 0) {
            return res.status(400).json({
                message: "Invalid CSV headers",
                errors: headerErrors
            });
        }

        if (rows.length === 0) {
            return res.status(400).json({
                message: "CSV file contains no question rows"
            });
        }

        if (rows.length > MAX_SIZE) {
            return res.status(400).json({
                message: "Please provide no more than 100 questions at a time"
            });
        }

        // Existing row validation remains unchanged.
        const results = rows.map((row, index) => {
            const validation = validateQuestionRow(row);

            return {
                rowNumber: index + 2,
                sr: row.SR || null,
                ...validation
            };
        });

        const validRows = results.filter(row => row.isValid);
        const invalidRows = results.filter(row => !row.isValid);

        return res.status(200).json({
            message: "CSV validation completed",
            totalRows: rows.length,
            validRows: validRows.length,
            invalidRows: invalidRows.length,
            results
        });
    });

    parser.on("error", error => {
        console.error("CSV parsing error:", error);

        return res.status(400).json({
            message: "Unable to parse CSV",
            error: error.message
        });
    });

    Readable.from(req.file.buffer).pipe(parser);
};

exports.bulkCreateQuestions = async (req, res) => {
    try {
        const { questions } = req.body;
        if (!Array.isArray(questions) || questions.length === 0) {
            return res.status(400).json({
                message: "Please provide a non-empty questions array"
            });
        }
        if (questions.length > MAX_SIZE) {
            return res.status(400).json({
                message: "Please provide no more than 100 questions at a time"
            });
        }
        const userDetails = {
            createdBy: req.get('X-User-ID'),
            channel: req.get('X-Channel-ID')
        };
        if (!userDetails.createdBy || !userDetails.channel) {
            return res.status(400).json({
                message: "User id or Channel id is missing in the request headers"
            });
        }

        const results = [];
        for (let i = 0; i < questions.length; i += BATCH_SIZE) {
            const batch = questions.slice(i, i + BATCH_SIZE);

            const batchResults = await Promise.allSettled(
                batch.map(async (question) => {
                    const rowNumber = question.sr || null;

                    const validationErrors = validateQuestion(question);

                    if (validationErrors.length > 0) {
                        return {
                            sr: rowNumber,
                            status: "FAILED",
                            errors: validationErrors
                        };
                    }

                    try {
                        const payload = buildAssessmentPayload(
                            question,
                            userDetails
                        );

                        const apiResponse = await createQuestion(
                            payload,
                            req.headers.cookie
                        );

                        if (
                            apiResponse.responseCode === "OK" &&
                            apiResponse.result?.node_id
                        ) {
                            return {
                                sr: rowNumber,
                                status: "SUCCESS",
                                node_id: apiResponse.result.node_id
                            };
                        }

                        return {
                            sr: rowNumber,
                            status: "FAILED",
                            error:
                                apiResponse.params?.errmsg ||
                                apiResponse.params?.err ||
                                "Assessment API returned an unsuccessful response"
                        };
                    } catch (error) {
                        console.error(
                            `Question creation failed for SR ${rowNumber}:`,
                            error.response?.data || error.message
                        );

                        return {
                            sr: rowNumber,
                            status: "FAILED",
                            error:
                                error.response?.data?.params?.errmsg ||
                                error.response?.data?.params?.err ||
                                error.message
                        };
                    }
                })
            );

            const currentBatchResults = batchResults.map((result, index) => {
                if (result.status === "fulfilled") {
                    return result.value;
                }

                return {
                    sr: batch[index].sr || null,
                    status: "FAILED",
                    error: result.reason?.message || "Unexpected error"
                };
            });

            results.push(...currentBatchResults);

            console.log(
                `Batch ${Math.floor(i / BATCH_SIZE) + 1} completed. ` +
                `Processed ${results.length}/${questions.length} questions.`
            );
        }
        const successful = results.filter(
            result => result.status === "SUCCESS"
        ).length;
        const failed = results.length - successful;
        return res.status(200).json({
            message: "Bulk question creation completed",
            totalQuestions: questions.length,
            successful,
            failed,
            results
        });
    } catch (error) {
        console.error("Bulk question creation error:", error);
        return res.status(500).json({
            message: "Unable to process bulk question creation"
        });
    }
};

const validateQuestionRow = (row) => {
    const errors = [];
    const question = (row.Question || "").trim();
    const options = [];
    if (!question) {
        errors.push("Question cannot be empty");
    }
    for (let i = 1; i <= 6; i++) {
        const optionText = (row[`Option${i}`] || "").trim();
        const correctValue = (row[`IsOption${i}Correct`] || "")
            .trim()
            .toUpperCase();
        if (!optionText && !correctValue) {
            continue;
        }
        if (!optionText) {
            errors.push(`Option${i} is empty but correctness value is provided`);
            continue;
        }
        if (correctValue !== "TRUE" && correctValue !== "FALSE") {
            errors.push(`IsOption${i}Correct must be TRUE or FALSE`);
            continue;
        }
        options.push({
            text: optionText,
            isCorrect: correctValue === "TRUE"
        });
    }
    if (options.length < 2) {
        errors.push("At least two options are required");
    }
    const correctOptions = options.filter(option => option.isCorrect);
    if (correctOptions.length !== 1) {
        errors.push("Exactly one option must be marked TRUE");
    }
    return {
        isValid: errors.length === 0,
        errors,
        question,
        options
    };
};


const createQuestion = async (payload, session) => {
    const response = await axios.post(
        `${envHelper.api_base_url}/action/assessment/v3/items/create`,
        payload,
        {
            headers: {
                "Content-Type": "application/json",
                "Cookie": session,
            }
        }
    );
    return response.data;
};


const escapeHtml = (value) => {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
};

const buildAssessmentPayload = (question, userDetails) => {
    const questionBody = {
        data: {
            plugin: {
                id: "org.ekstep.questionunit.mcq",
                version: "1.3",
                templateId: "horizontalMCQ"
            },

            data: {
                question: {
                    text: `<p>${escapeHtml(question.question.trim())}</p>\n`,
                    image: "",
                    audio: "",
                    audioName: "",
                    hint: ""
                },

                options: question.options.map(option => ({
                    text: `<p>${escapeHtml(option.text.trim())}</p>\n`,
                    image: "",
                    audio: "",
                    audioName: "",
                    hint: "",
                    isCorrect: option.isCorrect
                })),

                questionCount: 0,
                media: []
            },
            config: {
                metadata: {
                    max_score: 1,
                    isShuffleOption: false,
                    isPartialScore: true,
                    evalUnordered: false,
                    templateType: "Horizontal",
                    name: question.question.trim(),
                    title: question.question.trim(),
                    copyright: userDetails.copyright,
                    qlevel: "EASY",
                    category: "MCQ"
                },

                max_time: 0,
                max_score: 1,
                partial_scoring: true,
                layout: "Horizontal",
                isShuffleOption: false,
                questionCount: 1,
                evalUnordered: false
            },
            media: []
        }
    };

    const body = JSON.stringify(questionBody);

    return {
        request: {
            assessment_item: {
                objectType: "AssessmentItem",
                metadata: {
                    body: JSON.stringify(questionBody),
                    code: "NA",
                    isShuffleOption: false,
                    itemType: "UNIT",
                    version: 2,
                    category: "MCQ",
                    createdBy: userDetails.createdBy,
                    channel: userDetails.channel,
                    type: "mcq",
                    template: "NA",
                    template_id: "NA",
                    framework: "nulp",
                    max_score: 1,
                    isPartialScore: true,
                    evalUnordered: false,
                    templateType: "Horizontal",
                    name: question.question,
                    title: question.question,
                    copyright: "NULP",
                    qlevel: "EASY",
                    options: [
                        {
                            answer: true,
                            value: {
                                type: "text",
                                asset: "1"
                            }
                        }
                    ]
                },
                outRelations: []
            }
        }
    };
};

const validateQuestion = (question) => {
    const errors = [];
    if (!question || typeof question.question !== "string" ||
        !question.question.trim()) {
        errors.push("Question cannot be empty");
    }
    if (!Array.isArray(question.options)) {
        errors.push("Options must be an array");
        return errors;
    }
    const validOptions = question.options.filter(
        option => option &&
            typeof option.text === "string" &&
            option.text.trim()
    );
    if (validOptions.length < 2) {
        errors.push("At least two options are required");
    }

    if (validOptions.length !== question.options.length) {
        errors.push("Every option must have non-empty text");
    }

    if (question.options.some(
        option => typeof option.isCorrect !== "boolean"
    )) {
        errors.push("Every option must have a boolean isCorrect value");
    }

    const correctOptions = question.options.filter(
        option => option && option.isCorrect === true
    );

    if (correctOptions.length !== 1) {
        errors.push("Exactly one option must be marked correct");
    }

    return errors;
};

const REQUIRED_HEADERS = [
    'SR',
    'Question',
    'Option1',
    'IsOption1Correct',
    'Option2',
    'IsOption2Correct',
    'Option3',
    'IsOption3Correct',
    'Option4',
    'IsOption4Correct',
    'Option5',
    'IsOption5Correct',
    'Option6',
    'IsOption6Correct'
];

const validateCSVHeaders = (headers) => {
    const errors = [];

    const normalizedHeaders = headers.map(header =>
        (header || '').trim().replace(/^\uFEFF/, '').toLowerCase()
    );

    // Check empty headers
    if (normalizedHeaders.some(header => !header)) {
        errors.push('CSV contains an empty column name');
    }

    // Check duplicate headers (case-insensitive)
    const seen = new Set();

    normalizedHeaders.forEach(header => {
        if (!header) return;

        if (seen.has(header)) {
            errors.push(`Duplicate column: ${header}`);
        }

        seen.add(header);
    });

    // Check missing headers
    const requiredHeaders = REQUIRED_HEADERS.map(header =>
        header.toLowerCase()
    );

    requiredHeaders.forEach(header => {
        if (!seen.has(header)) {
            errors.push(`Missing column: ${header}`);
        }
    });

    // Check unexpected headers
    normalizedHeaders.forEach(header => {
        if (header && !requiredHeaders.includes(header)) {
            errors.push(`Unexpected column: ${header}`);
        }
    });

    return errors;
};